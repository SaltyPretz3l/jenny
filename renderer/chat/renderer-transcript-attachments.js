(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../inventory/artifact-figure'), require('../inventory/action-button'));
    return;
  }
  root.rendererTranscriptAttachmentsUtils = factory(root.inventoryArtifactFigure || null, null);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (inventoryArtifactFigure, inventoryActionButtonModule) {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  // Marks under a sent prompt: a quiet caption line, a 12 px icon and a few words each.
  const SKILL_ICON = '<svg class="message-mark-icon message-mark-icon--fill" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5l1.6 4.2L14 7.5l-4.4 1.8L8 13.5 6.4 9.3 2 7.5l4.4-1.8z"/></svg>';
  const IMAGE_ICON = '<svg class="message-mark-icon" viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="2"/><path d="m2.5 11 3.5-3.5 3 3 2-2 2.5 2.5"/></svg>';
  const BOARD_ICON = '<svg class="message-mark-icon" viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="2"/><rect x="4.5" y="5" width="3" height="3" rx=".6"/><rect x="9" y="7.5" width="2.5" height="3.5" rx=".6"/></svg>';
  // "{name} board", except a name that already ends in the whole word ("New board") stands alone.
  function boardMarkLabel(boardName) {
    if (/(^|[^\p{L}\p{N}_])board$/iu.test(String(boardName).trim())) return boardName;
    return jt('chat.messageMark.board', '{name} board', { name: boardName });
  }
  function isLocalAttachmentAssetPath(raw) {
    const normalized = String(raw || '').trim();
    if (!normalized) return false;
    if (/^\\\\/.test(normalized)) return false;
    if (/^\/\//.test(normalized)) return false;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(normalized) && !/^[a-zA-Z]:[\\/]/.test(normalized)) {
      return false;
    }
    if (/^[a-zA-Z]:[\\/]/.test(normalized)) return true;
    if (/^\//.test(normalized)) return true;
    return false;
  }
  function toFileAssetUrl(assetPath) {
    const normalized = String(assetPath || '').trim();
    if (!normalized) {
      return '';
    }
    if (!isLocalAttachmentAssetPath(normalized)) {
      return '';
    }
    const withForwardSlashes = normalized.replace(/\\/g, '/');
    const prefixed = withForwardSlashes.startsWith('/') ? withForwardSlashes : `/${withForwardSlashes}`;
    try {
      const fileUrl = new URL('file:///');
      fileUrl.pathname = prefixed;
      return fileUrl.toString();
    } catch (_error) {
      const encodedPath = prefixed
        .split('/')
        .map((segment, index) => {
          if (!segment) return '';
          if (index === 1 && /^[A-Za-z]:$/.test(segment)) return segment;
          return encodeURIComponent(segment);
        })
        .join('/');
      return `file://${encodedPath}`;
    }
  }

  // "640 B", "4.2 KB", "18 KB", "1.3 MB"; '' when unknown.
  function formatAttachmentSize(bytes) {
    const value = Number(bytes);
    if (!Number.isFinite(value) || value <= 0) return '';
    if (value < 1024) return `${Math.round(value)} B`;
    const kb = value / 1024;
    if (kb < 10) return `${kb.toFixed(1)} KB`;
    if (kb < 1024) return `${Math.round(kb)} KB`;
    return `${(kb / 1024).toFixed(1)} MB`;
  }

  // A text file's type word: letters and digits, at most 4, upper case.
  function attachmentTypeLabel(attachment) {
    const raw = String(attachment?.extension || '').trim() || (String(attachment?.displayName || '').match(/\.([A-Za-z0-9]+)$/) || [])[1] || '';
    return raw.replace(/^\./, '').replace(/[^A-Za-z0-9]/g, '').slice(0, 4).toUpperCase();
  }

  // A file's sheet with its type on it; a Team chat's file card (renderer-team-files.js) draws the same one.
  function fileIconHtml(word) {
    const type = String(word || '').replace(/[^A-Za-z0-9]/g, '');
    return `<svg class="message-file-icon" viewBox="0 0 30 36" aria-hidden="true"><path class="message-file-icon-sheet" d="M4 1.5h15l7.5 7.5v24a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-29.5a2 2 0 0 1 2-2z"/><path class="message-file-icon-fold" d="M19 1.5V9h7.5"/>${type ? `<text x="14.5" y="27" text-anchor="middle" font-size="7.5">${type}</text>` : ''}</svg>`;
  }

  // Row 143 S4: a file name as [stem, extension] so a tile can shorten the stem and keep ".mp4".
  // The extension is the last "." and 1 to 5 letters or digits; a name without one is all stem.
  function splitAttachmentName(name) {
    const text = String(name || '');
    const match = /^(.+?)(\.[A-Za-z0-9]{1,5})$/.exec(text);
    return match ? [match[1], match[2]] : [text, ''];
  }

  // Row 143 S4: m:ss from whole seconds (the one clock formatter for audio and video meta lines).
  function formatClock(seconds) {
    const total = Math.max(Math.floor(Number(seconds) || 0), 0);
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
  }

  const PICTURES_SHOWN = 4;
  const EXPANDED_MAX = 200;
  const expandedPictures = new Set(); // message ids whose picture block shows them all, across re-renders

  // "+4" on a picture block: the rest appear in place and focus moves to the first of them.
  function showMorePictures(button) {
    const block = button.closest('.message-pictures');
    const key = button.dataset.messagePicturesMore;
    if (!block) return;
    if (key) {
      expandedPictures.add(key);
      while (expandedPictures.size > EXPANDED_MAX) expandedPictures.delete(expandedPictures.values().next().value);
    }
    block.dataset.expanded = 'true';
    button.remove();
    block.querySelectorAll('.message-picture')[PICTURES_SHOWN]?.focus?.();
  }

  const PLAY_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 3.5v9l7-4.5z"/></svg>';
  const PAUSE_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 3.5h2v9H5zM9 3.5h2v9H9z"/></svg>';

  // The seek line's spoken value: "0:13 of 0:42"; just the elapsed time while the length is unknown.
  function positionText(elapsed, duration) {
    return duration > 0 ? jt('chat.attachments.audioPositionText', '{elapsed} of {duration}', { elapsed: formatClock(elapsed), duration: formatClock(duration) }) : formatClock(elapsed);
  }

  // Row 143 S4 (C6): drives the sent-audio tiles. The transcript bindings own the delegated click and keydown
  // listeners and hand every event here first; media events are listened to on each clip this controller touched.
  function createMessageAudioController() {
    const touched = new Map(); // audio element -> { rest: the stopped meta text, onMedia }
    const MEDIA_EVENTS = ['timeupdate', 'play', 'pause', 'ended', 'loadedmetadata'];

    function detach(audio) {
      const record = touched.get(audio);
      if (!record) return;
      MEDIA_EVENTS.forEach((name) => audio.removeEventListener(name, record.onMedia));
      touched.delete(audio);
    }

    function durationOf(audio, tile) {
      const max = Number(tile.querySelector('[data-message-audio-seek]')?.getAttribute('aria-valuemax'));
      if (max > 0) return max;
      return Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
    }

    function sync(audio, stopped) {
      const record = touched.get(audio);
      const tile = audio.closest('.message-audio');
      if (!record || !tile) return;
      const track = tile.querySelector('[data-message-audio-seek]');
      const duration = durationOf(audio, tile);
      if (track && duration && !Number(track.getAttribute('aria-valuemax'))) track.setAttribute('aria-valuemax', String(Math.round(duration)));
      const playing = !stopped && !audio.paused;
      const now = stopped ? 0 : Math.min(Math.max(Number(audio.currentTime) || 0, 0), duration || Infinity);
      const state = playing ? 'playing' : 'paused';
      if (tile.dataset.audioState !== state) {
        tile.dataset.audioState = state;
        const button = tile.querySelector('[data-message-audio-play]');
        const name = tile.querySelector('.message-file-name')?.getAttribute('title') || '';
        if (button) {
          button.innerHTML = playing ? PAUSE_ICON : PLAY_ICON;
          button.setAttribute('aria-label', playing ? jt('chat.attachments.audioPause', 'Pause {name}', { name }) : jt('chat.attachments.audioPlay', 'Play {name}', { name }));
        }
      }
      const meta = tile.querySelector('[data-message-audio-meta]');
      if (meta) {
        meta.textContent = !playing && now <= 0 ? record.rest
          : duration ? jt('chat.attachments.audioProgress', '{elapsed} / {duration}', { elapsed: formatClock(now), duration: formatClock(duration) }) : formatClock(now);
      }
      tile.querySelector('.message-audio-fill')?.style.setProperty('inline-size', `${duration ? (now / duration * 100).toFixed(2) : '0'}%`);
      if (track) {
        track.setAttribute('aria-valuenow', String(Math.round(now)));
        track.setAttribute('aria-valuetext', positionText(now, duration));
      }
    }

    function touch(audio, tile) {
      if (touched.has(audio)) return;
      const onMedia = (event) => {
        // A tile that left the page (a re-render, another chat) stops at its clip's next event.
        if (!audio.isConnected) { audio.pause(); detach(audio); return; }
        if (event.type === 'ended') { audio.currentTime = 0; sync(audio, true); } else sync(audio);
      };
      touched.set(audio, { rest: tile.querySelector('[data-message-audio-meta]')?.textContent || '', onMedia });
      MEDIA_EVENTS.forEach((name) => audio.addEventListener(name, onMedia));
    }

    // A tile that left the DOM (a re-render) stops: the next handler to run pauses its clip.
    function sweep() {
      [...touched.keys()].forEach((audio) => {
        if (audio.isConnected) return;
        audio.pause();
        detach(audio);
      });
    }

    function start(audio) {
      touched.forEach((_record, other) => {
        if (other === audio || other.paused) return;
        other.pause();
        sync(other);
      });
      const started = audio.play();
      if (started && typeof started.catch === 'function') started.catch(() => sync(audio));
    }

    function handleClick(event) {
      sweep();
      const target = event?.target;
      const more = target?.closest?.('[data-message-pictures-more]');
      if (more) { showMorePictures(more); return true; }
      const play = target?.closest?.('[data-message-audio-play]');
      const seek = play ? null : target?.closest?.('[data-message-audio-seek]');
      const tile = (play || seek)?.closest('.message-audio');
      const audio = tile?.querySelector('audio');
      if (!audio) return false;
      touch(audio, tile);
      if (play) {
        if (audio.paused) start(audio); else audio.pause();
        sync(audio);
        return true;
      }
      const rect = seek.getBoundingClientRect();
      const duration = durationOf(audio, tile);
      if (rect.width > 0 && duration > 0) {
        audio.currentTime = Math.min(Math.max((event.clientX - rect.left) / rect.width, 0), 1) * duration;
        sync(audio);
      }
      return true;
    }

    function handleKeydown(event) {
      sweep();
      const seek = event?.target?.closest?.('[data-message-audio-seek]');
      const tile = seek?.closest('.message-audio');
      const audio = tile?.querySelector('audio');
      if (!audio || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return false;
      const duration = durationOf(audio, tile);
      const current = Number(audio.currentTime) || 0;
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? duration : current + (event.key === 'ArrowRight' ? 5 : -5);
      touch(audio, tile);
      event.preventDefault();
      audio.currentTime = Math.min(Math.max(next, 0), duration || Infinity);
      sync(audio);
      return true;
    }

    function dispose() {
      [...touched.keys()].forEach((audio) => {
        audio.pause();
        detach(audio);
      });
    }

    return { handleClick, handleKeydown, dispose };
  }

  function createTranscriptAttachmentsRenderer(deps) {
    const { escapeHtml } = deps || {};

    function actionButtonRef() {
      return inventoryActionButtonModule || (typeof globalThis.inventoryActionButton === 'function' ? globalThis.inventoryActionButton : null);
    }

    function unavailableMedia(kind) {
      const label = kind === 'audio' ? jt('chat.attachments.audioUnavailable', 'Audio unavailable')
        : kind === 'video' ? jt('chat.attachments.videoUnavailable', 'Video unavailable') : jt('artifacts.image.unavailable', 'Image unavailable');
      return `<div class="message-attachment-card message-attachment-unavailable" role="status">${escapeHtml(label)}</div>`;
    }

    function markSpan(kind, icon, labelHtml, title) {
      return `<span class="message-mark" data-message-mark="${kind}" title="${escapeHtml(title)}">${icon}<span class="message-mark-label">${labelHtml}</span></span>`;
    }

    // Order: what the person chose (skill, /image), then where it came from (board).
    function renderMarks(message) {
      const marks = [];
      const skill = message?.skill_invocation;
      const skillName = String(skill?.name || '').trim();
      if (skillName) {
        const command = String(skill?.command || '').trim();
        marks.push(markSpan('skill', SKILL_ICON,
          `<span class="sr-only">${escapeHtml(jt('chat.messageMark.skillPrefix', 'Skill:'))} </span>${escapeHtml(command ? jt('chat.messageMark.skill', '/{command}', { command }) : skillName)}`,
          jt('chat.messageMark.skillTitle', 'Sent with the {name} skill', { name: skillName })));
      }
      if (message?.role === 'user' && message?.image_prompt_pin) {
        marks.push(markSpan('image', IMAGE_ICON, escapeHtml(jt('chat.messageMark.image', 'Drawn as written')),
          jt('chat.messageMark.imageTitle', 'The prompt went to the image model unchanged')));
      }
      // Named once the Board page has shown the board in this run. renderer-board-block-row.js reads
      // data-message-mark="board" to tell a board turn: keep it on both forms.
      if (message?.role === 'user' && message?.board_id) {
        const boardId = String(message.board_id);
        const boardName = String(globalThis.rendererChatSurfaceLiveUtils?.boardNameOf?.(boardId) || '');
        const makeButton = actionButtonRef();
        if (boardName && makeButton) {
          marks.push(makeButton({
            plain: true,
            className: 'message-mark message-mark--link',
            title: jt('chat.messageMark.boardOpenTitle', 'Open this board'),
            dataset: { 'message-mark': 'board', 'board-id': boardId },
            trustedHtml: `${BOARD_ICON}<span class="message-mark-label">${escapeHtml(boardMarkLabel(boardName))}</span>`,
          }));
        } else {
          marks.push(markSpan('board', BOARD_ICON, escapeHtml(jt('chat.messageMark.boardUnnamed', 'From a board')),
            jt('chat.messageMark.boardUnnamedTitle', 'Sent with the board beside it')));
        }
      }
      return marks.length ? `<div class="message-marks">${marks.join('')}</div>` : '';
    }

    function renderTextFile(attachment) {
      const name = String(attachment?.displayName || '').trim() || jt('chat.attachments.attachment', 'Attachment');
      const type = attachmentTypeLabel(attachment);
      const meta = [type, formatAttachmentSize(attachment?.sizeBytes)].filter(Boolean);
      if (attachment?.truncated) meta.push(jt('chat.attachments.firstPartOnly', 'first part only'));
      const metaText = meta.length ? meta.join(' · ') : jt('chat.attachments.textAttachment', 'text attachment');
      return `<div class="message-file" title="${escapeHtml(name)}"><span class="message-file-lead">${fileIconHtml(type)}</span>`
        + `<span class="message-file-copy">${nameMarkup('message-file-name', name)}<span class="message-file-meta">${escapeHtml(metaText)}</span></span></div>`;
    }

    // C3: the stem shortens with an ellipsis, the extension never does; the title keeps the full name.
    function nameMarkup(className, name) {
      const [stem, ext] = splitAttachmentName(name);
      return `<span class="${className}" dir="auto" title="${escapeHtml(name)}"><span class="attachment-name-stem">${escapeHtml(stem)}</span>${ext ? `<span class="attachment-name-ext">${escapeHtml(ext)}</span>` : ''}</span>`;
    }

    // D4 A: a sent audio clip is a file tile with a small player; createMessageAudioController drives it.
    function renderAudio(attachment, mediaUrl) {
      const name = attachment.displayName || jt('chat.attachments.audioAttachment', 'Audio attachment');
      const seconds = Math.max(Math.round(Number(attachment.durationMs || 0) / 1000), 0);
      const duration = formatClock(seconds);
      const meta = attachment.sourceKind !== 'file'
        ? (attachment.transcriptStatus === 'complete' ? jt('chat.attachments.voiceTranscriptReady', 'voice attachment - transcript ready')
          : attachment.transcriptStatus === 'error' ? jt('chat.attachments.voiceTranscriptFailed', 'voice attachment - transcript failed')
            : jt('chat.attachments.voiceAttachment', 'voice attachment'))
        : seconds ? jt('chat.attachments.audioHeard', '{duration} · Jenny heard all of it', { duration }) : jt('chat.attachments.audioHeardNoDuration', 'Jenny heard all of it');
      return `<div class="message-file message-audio" data-audio-state="paused" title="${escapeHtml(jt('chat.attachments.audioTitle', '{name} · plays the copy Jenny sent to the model', { name }))}">`
        + '<span class="message-file-lead">' + (actionButtonRef()?.({ plain: true, className: 'message-media-play', dataset: { 'message-audio-play': '' },
          ariaLabel: jt('chat.attachments.audioPlay', 'Play {name}', { name }), trustedHtml: PLAY_ICON }) || '') + '</span>'
        + `<span class="message-file-copy">${nameMarkup('message-file-name', name)}<span class="message-file-meta" data-message-audio-meta>${escapeHtml(meta)}</span></span>`
        + `<span class="message-audio-track" role="slider" tabindex="0" aria-label="${escapeHtml(jt('chat.attachments.audioPosition', 'Position'))}" aria-valuemin="0" aria-valuemax="${seconds}" aria-valuenow="0"`
        + ` aria-valuetext="${escapeHtml(positionText(0, seconds))}" data-message-audio-seek><span class="message-audio-fill"></span></span>`
        + `<audio class="message-audio-media" preload="metadata" src="${escapeHtml(mediaUrl)}" hidden></audio></div>`;
    }

    // Row 275: a sent video is the same tile, its first still in the icon's place; a click opens the viewer on its stills.
    function renderVideo(attachment, mediaUrl) {
      const name = String(attachment.displayName || '').trim() || jt('chat.attachments.attachment', 'Attachment');
      const count = Number.isInteger(attachment.stillCount) && attachment.stillCount > 0 ? attachment.stillCount : 8;
      const seconds = Math.max(Math.round(Number(attachment.durationMs || 0) / 1000), 0);
      const meta = seconds
        ? jt('chat.attachments.videoSeen', '{duration} · Jenny saw {count} stills, no sound', { duration: formatClock(seconds), count })
        : jt('chat.attachments.videoSeenNoDuration', 'Jenny saw {count} stills, no sound', { count });
      const id = String(attachment.id || '').trim();
      const still = mediaImage(mediaUrl, name) + `<span class="message-media-play" aria-hidden="true">${PLAY_ICON}</span>`;
      const lead = id && actionButtonRef() ? actionButtonRef()({ plain: true, className: 'message-file-lead message-file-lead--open',
        title: jt('chat.attachments.videoViewTitle', 'View the {count} stills', { count }), ariaLabel: jt('chat.attachments.videoViewAria', 'View the {count} stills from {name}', { count, name }),
        dataset: { 'image-viewer-open': 'video', 'image-id': id, 'session-id': '' }, trustedHtml: still }) : `<span class="message-file-lead">${still}</span>`;
      return `<div class="message-file message-video" title="${escapeHtml(name)}">${lead}`
        + `<span class="message-file-copy">${nameMarkup('message-file-name', name)}<span class="message-file-meta">${escapeHtml(meta)}</span></span></div>`;
    }

    // Its button is marked data-unavailable when the file is gone (the transcript's error listener).
    function mediaImage(src, alt) {
      return `<img class="message-media-image" src="${escapeHtml(src)}" alt="${escapeHtml(alt)}" decoding="async">`;
    }

    // Row 275: two or more pictures as one block, four shown and "+4" on the last; that one shows the rest in place,
    // every other opens the viewer. One picture keeps the image frame.
    function renderPictures(message, pictures) {
      const makeButton = actionButtonRef();
      const key = String(message?.id || '');
      const expanded = key !== '' && expandedPictures.has(key);
      const more = pictures.length - PICTURES_SHOWN;
      const tiles = pictures.map((attachment, index) => {
        const name = attachment.displayName || jt('artifacts.image.attachment', 'Image attachment');
        const image = mediaImage(toFileAssetUrl(attachment.assetPath), name);
        const id = String(attachment.id || '').trim();
        const covers = more > 0 && !expanded && index === PICTURES_SHOWN - 1;
        const open = id ? makeButton({ plain: true, className: 'message-picture', title: name, ariaLabel: jt('chat.artifactFigure.viewAria', 'View {title}', { title: name }),
          dataset: { 'image-viewer-open': 'attachment', 'image-id': id, 'session-id': '' }, trustedHtml: image }) : `<span class="message-picture">${image}</span>`;
        return covers ? open + makeButton({ plain: true, className: 'message-pictures-more', dataset: { 'message-pictures-more': key },
          label: jt('chat.attachments.morePictures', '+{count}', { count: more }), ariaLabel: jt('chat.attachments.morePicturesAria', 'Show {count} more pictures', { count: more }) }) : open;
      });
      return `<div class="message-pictures" data-count="${pictures.length}"${more > 0 ? ` data-expanded="${expanded}"` : ''} role="group"`
        + ` aria-label="${escapeHtml(jt('chat.attachments.picturesAria', '{count} pictures', { count: pictures.length }))}">${tiles.join('')}</div>`;
    }

    function renderFile(attachment) {
      const isImage = String(attachment?.kind || '').trim() === 'image';
      const isAudio = String(attachment?.kind || '').trim() === 'audio';
      const isVideo = String(attachment?.kind || '').trim() === 'video';
      const mediaUrl = isImage || isAudio || isVideo ? toFileAssetUrl(attachment?.assetPath) : '';
      if (isImage) {
        if (!mediaUrl) {
          return unavailableMedia('image');
        }
        const name = attachment.displayName || jt('artifacts.image.attachment', 'Image attachment');
        return inventoryArtifactFigure ? inventoryArtifactFigure.renderSourceFigure({
          kind: 'attachment', id: String(attachment.id || '').trim(), sessionId: '', src: mediaUrl, alt: name, caption: name,
          labels: {
            viewAria: jt('chat.artifactFigure.viewAria', 'View {title}', { title: name }),
            unavailable: jt('chat.artifactFigure.unavailable', 'Image unavailable'),
            copy: jt('chat.artifactFigure.copyImage', 'Copy image'),
            saveAs: jt('chat.artifactFigure.saveAs', 'Save as…'),
            actions: jt('chat.artifactFigure.actions', 'Image actions'),
          },
        }) : unavailableMedia('image');
      }
      if (isAudio) {
        if (!mediaUrl) {
          return unavailableMedia('audio');
        }
        return renderAudio(attachment, mediaUrl);
      }
      if (isVideo) {
        return mediaUrl && inventoryArtifactFigure ? renderVideo(attachment, mediaUrl) : unavailableMedia('video');
      }
      return renderTextFile(attachment);
    }

    function renderMessageAttachments(message) {
      const attachments = Array.isArray(message?.attachments) ? message.attachments : [];
      const marks = renderMarks(message);
      if (!attachments.length && !marks) {
        return '';
      }
      const pictures = actionButtonRef() ? attachments.filter((entry) => String(entry?.kind || '').trim() === 'image' && toFileAssetUrl(entry.assetPath)) : [];
      const block = pictures.length > 1 ? renderPictures(message, pictures) : '';
      const rest = block ? attachments.filter((entry) => !pictures.includes(entry)) : attachments;
      const files = rest.length ? `<div class="message-files">${rest.map(renderFile).join('')}</div>` : '';
      return `<div class="message-attachments">${marks}${block}${files}</div>`;
    }

    return {
      renderMessageAttachments,
    };
  }

  return {
    createTranscriptAttachmentsRenderer,
    toFileAssetUrl,
    attachmentTypeLabel,
    fileIconHtml,
    splitAttachmentName,
    createMessageAudioController,
  };
});
