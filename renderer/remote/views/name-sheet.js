'use strict';

// The sheet that asks for one name (row 277, Wave 5), for projects, boards and a team's projects and chats.
const { button, field } = require('../remote-dom');
const { openSheet } = require('../remote-overlay');
const { statusLine, pad } = require('../remote-places');

const NAME_MAX = 80;

const nameText = (jt) => jt('remote.pwa.manage.name', 'Name');
const saveText = (jt) => jt('remote.pwa.manage.save', 'Save');

// One field and its button. `send(name, line)` answers with the PC's answer, or null once it has said why not. `done`
// follows only while the sheet is still open: someone who closed it has gone on to something else.
function openNameSheet(screen, {
  title, label = nameText(screen.jt), value = '', yes = saveText(screen.jt), maxLength = NAME_MAX, send, done = () => {},
}) {
  const doc = screen.host().ownerDocument;
  const input = field(doc, {
    id: 'given-name', ariaLabel: label, placeholder: label, value, maxLength, dataset: { key: 'name' },
  });
  const line = statusLine(doc);
  const save = button(doc, {
    variant: 'primary', label: yes, disabled: true, dataset: { key: 'save' },
  });
  const wanted = () => input.control.value.trim();
  const usable = () => wanted() !== '' && wanted() !== value;
  let open = true;
  let sheet = null;
  const submit = () => {
    if (!usable()) return;
    void screen.once('name', async () => {
      const answer = await send(wanted(), line);
      if (!answer || !open) return;
      sheet.close();
      done(answer);
    }, save);
  };
  input.control.addEventListener('input', () => { save.disabled = !usable(); });
  input.control.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    submit();
  });
  save.addEventListener('click', submit);
  sheet = openSheet(doc, screen.host(), { title, children: [pad(doc, [input.root, line, save])], onClose: () => { open = false; } });
  input.control.focus();
}

module.exports = { openNameSheet };
