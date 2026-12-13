/* takepick page: renders the manifest in #data, saves the choices to /choices and keeps a local draft. */
'use strict';

const data = JSON.parse(document.querySelector('#data').textContent);
const form = document.querySelector('#picks');
const nav = document.querySelector('#nav');
const statusLine = document.querySelector('#status');
const saveButton = document.querySelector('#save');
const draftKey = `takepick-${data.key}-v1`;
const SKIP = 'skip';
const OTHER = 'other';
// A plain hyphen, an en dash or an em dash, so a range typed on a phone still parses.
const DASH = /\s*[-\u2013\u2014]\s*/;
let dirty = false;

const escapeHtml = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
// Escape first, then wrap the Latin runs, so an entity such as &amp; is never split.
const persian = (value) =>
  String(value)
    .split(/([A-Za-z]+(?:\s+[A-Za-z]+)*)/)
    .map((part, i) => (i % 2 ? `<bdi dir="ltr">${escapeHtml(part)}</bdi>` : escapeHtml(part)))
    .join('');
const time = (seconds) => seconds.toFixed(2);
const sectionFor = (line) => document.getElementById(`line-${line.id}`);
const checkedValue = (scope, name) => {
  const input = scope.querySelector(`input[name="${name}"]:checked`);
  return input ? input.value : SKIP;
};
const checkedValues = (scope) =>
  Array.from(scope.querySelectorAll('input:checked'), (input) => input.value);
const setRadio = (scope, name, value) => {
  scope.querySelectorAll(`input[name="${name}"]`).forEach((input) => {
    input.checked = input.value === value;
  });
};
const setChecked = (scope, values) => {
  scope.querySelectorAll('input[type=radio], input[type=checkbox]').forEach((input) => {
    input.checked = values.includes(input.value);
  });
};

function video(src, cameraStart, label) {
  return `<video controls playsinline preload="none" poster="${escapeHtml(src.replace(/\.mp4$/, '.jpg'))}" data-camera-start="${cameraStart}" aria-label="${escapeHtml(label)}" src="${escapeHtml(src)}"></video>`;
}

function defaultChoice(line) {
  const picked = line.takes.find((take) => take.pick) || line.takes[0];
  return picked ? `take-${picked.n}` : SKIP;
}

function takeMarkup(line, take, selected) {
  const value = `take-${take.n}`;
  const badge = take.pick ? '<span class="badge">Agent\'s pick</span>' : '';
  const note = take.note ? `<p class="take-note">${escapeHtml(take.note)}</p>` : '';
  return `<div class="candidate">
    ${video(take.src, take.clip_start, `${line.id} take ${take.n}`)}
    <label class="pick-label"><input type="radio" name="${line.id}" value="${value}"${selected === value ? ' checked' : ''}>Take ${take.n}${badge}</label>
    <div class="times" dir="ltr">${time(take.start)} to ${time(take.end)} s</div>${note}
    <p class="transcript" lang="fa" dir="rtl">${persian(take.text)}</p></div>`;
}

function regionMarkup(line) {
  const region = line.region;
  return `<details><summary>Show the whole line · ${time(region.start)} to ${time(region.end)} s</summary>
    <div class="region">${video(region.src, region.start, `${line.id} whole line`)}
    <div class="region-info"><p>Includes every listed take and the footage between them.</p>
    <output class="clock" aria-label="Camera time">Camera ${time(region.start)} s</output>
    <button type="button" class="small-button" data-mark="start">Use time as start</button><button type="button" class="small-button" data-mark="end">Use time as end</button>
    <p class="help">Pause on the word you want, then set its camera time below.</p></div></div></details>`;
}

function lineMarkup(line) {
  const selected = defaultChoice(line);
  const takes = line.takes.map((take) => takeMarkup(line, take, selected)).join('');
  const grid = line.takes.length
    ? `<div class="grid">${takes}</div>`
    : '<p class="empty">No take found in the footage. Enter a range or leave it out.</p>';
  const tag = line.optional ? '<span class="tag">optional</span>' : '';
  const region = line.region ? regionMarkup(line) : '';
  const id = escapeHtml(line.id);
  return `<section id="line-${line.id}" aria-labelledby="line-title-${line.id}">
    <h2 id="line-title-${line.id}">Line ${id}${tag}</h2>
    <p class="script" lang="fa" dir="rtl">${persian(line.script)}</p>
    ${grid}
    ${region}
    <div class="choice"><label class="pick-label"><input type="radio" name="${line.id}" value="${OTHER}">Other: start to end</label>
    <input type="text" id="other-${line.id}" aria-label="Line ${id} other start to end" dir="ltr" placeholder="123.45 - 127.80" autocomplete="off">
    <p class="help">Seconds or mm:ss, for example 123.45 - 127.80 or 2:03.45 - 2:07.80.</p></div>
    <div class="choice"><label class="pick-label"><input type="radio" name="${line.id}" value="${SKIP}"${selected === SKIP ? ' checked' : ''}>Leave this line out</label></div>
    <label class="notes-label" for="note-${line.id}">Notes</label>
    <textarea id="note-${line.id}" dir="auto" placeholder="Anything to keep in mind for this line"></textarea>
  </section>`;
}

function questionMarkup(question) {
  const type = question.multi ? 'checkbox' : 'radio';
  const picked = question.options.filter((option) => option.pick).map((option) => option.id);
  const checked = picked.length ? picked : [question.options[0].id];
  const options = question.options
    .map((option) => {
      const badge = option.pick ? '<span class="badge">Agent\'s pick</span>' : '';
      const note = option.note ? `<p class="help option-note">${escapeHtml(option.note)}</p>` : '';
      return `<label class="option"><input type="${type}" name="question-${question.id}" value="${escapeHtml(option.id)}"${checked.includes(option.id) ? ' checked' : ''}>${escapeHtml(option.label)}${badge}</label>${note}`;
    })
    .join('');
  return `<fieldset class="question" id="question-${question.id}"><legend>${escapeHtml(question.text)}</legend>${options}
    <label class="notes-label" for="question-note-${question.id}">Notes</label>
    <textarea id="question-note-${question.id}" dir="auto"></textarea></fieldset>`;
}

function questionsMarkup() {
  if (!data.questions.length) return '';
  return `<section id="questions" aria-labelledby="questions-title"><h2 id="questions-title">Questions</h2>${data.questions.map(questionMarkup).join('')}</section>`;
}

function parseSeconds(text) {
  const parts = text.split(':');
  if (parts.length > 2 || parts.some((part) => !/^\d+(?:\.\d+)?$/.test(part))) return NaN;
  if (parts.length === 2 && Number(parts[1]) >= 60) return NaN;
  return parts.reduce((total, part) => total * 60 + Number(part), 0);
}

function parseRange(text) {
  const parts = text.trim().split(DASH);
  if (parts.length !== 2) return null;
  const [start, end] = parts.map((part) => parseSeconds(part.trim()));
  if (![start, end].every(Number.isFinite) || start < 0 || end <= start || end > data.duration)
    return null;
  return { start, end };
}

function lineChoice(line, selected, note, input) {
  input.classList.remove('error-field');
  input.removeAttribute('aria-invalid');
  if (selected === SKIP) return { choice: 'skip', note };
  if (selected === OTHER) {
    const range = parseRange(input.value);
    if (!range) {
      input.classList.add('error-field');
      input.setAttribute('aria-invalid', 'true');
      input.focus();
      throw new Error(
        `Line ${line.id}: enter a start before the end, within 0 to ${time(data.duration)} seconds.`,
      );
    }
    return { choice: 'other', start: range.start, end: range.end, note };
  }
  const number = Number(selected.slice('take-'.length));
  const take = line.takes.find((candidate) => candidate.n === number);
  return { choice: 'take', take: take.n, start: take.start, end: take.end, note };
}

function collect() {
  const lines = {};
  for (const line of data.lines) {
    const section = sectionFor(line);
    lines[line.id] = lineChoice(
      line,
      checkedValue(section, line.id),
      section.querySelector('textarea').value,
      section.querySelector('input[type=text]'),
    );
  }
  const answers = {};
  for (const question of data.questions) {
    const fieldset = document.getElementById(`question-${question.id}`);
    const options = checkedValues(fieldset);
    if (!options.length) throw new Error(`${question.text} Pick at least one option.`);
    answers[question.id] = { options, note: fieldset.querySelector('textarea').value };
  }
  return { lines, answers };
}

function snapshot() {
  const lines = {};
  for (const line of data.lines) {
    const section = sectionFor(line);
    lines[line.id] = {
      selected: checkedValue(section, line.id),
      other: section.querySelector('input[type=text]').value,
      note: section.querySelector('textarea').value,
    };
  }
  const answers = {};
  for (const question of data.questions) {
    const fieldset = document.getElementById(`question-${question.id}`);
    answers[question.id] = {
      selected: checkedValues(fieldset),
      note: fieldset.querySelector('textarea').value,
    };
  }
  return { lines, answers };
}

function changed() {
  dirty = true;
  statusLine.textContent = 'Unsaved changes';
  statusLine.classList.remove('error');
  try {
    localStorage.setItem(draftKey, JSON.stringify(snapshot()));
  } catch {
    /* Saving still works without browser storage. */
  }
}

function applySaved(saved) {
  const savedLines = saved.lines || {};
  const stale = [];
  const sameTime = (a, b) => Math.abs(a - b) <= 0.001;
  for (const line of data.lines) {
    const choice = savedLines[line.id];
    if (!choice) continue;
    const section = sectionFor(line);
    if (choice.choice === 'take') {
      // The take number alone proves nothing after a rematch: the
      // saved range must still be that take's range, or the saved
      // choice is stale for this document. Flag it for reselection
      // and leave the current default untouched instead of silently
      // pointing the choice at different footage.
      const take = line.takes.find((candidate) => candidate.n === choice.take);
      if (
        take &&
        Number.isFinite(choice.start) &&
        Number.isFinite(choice.end) &&
        sameTime(take.start, choice.start) &&
        sameTime(take.end, choice.end)
      ) {
        setRadio(section, line.id, `take-${choice.take}`);
      } else {
        stale.push(line.id);
        section.classList.add('stale-choice');
      }
    } else if (choice.choice === 'skip') {
      setRadio(section, line.id, SKIP);
    } else if (
      choice.choice === 'other' &&
      Number.isFinite(choice.start) &&
      Number.isFinite(choice.end)
    ) {
      setRadio(section, line.id, OTHER);
      // Exact saved values, never rounded for display: "1.234" must
      // restore as 1.234, not the two-decimal clock format.
      section.querySelector('input[type=text]').value = `${choice.start} - ${choice.end}`;
    } else {
      stale.push(line.id);
      section.classList.add('stale-choice');
    }
    section.querySelector('textarea').value = choice.note || '';
  }
  const savedAnswers = saved.answers || {};
  for (const question of data.questions) {
    const answer = savedAnswers[question.id];
    if (!answer) continue;
    const fieldset = document.getElementById(`question-${question.id}`);
    setChecked(fieldset, answer.options || []);
    fieldset.querySelector('textarea').value = answer.note || '';
  }
  return stale;
}

function applyDraft(draft) {
  for (const line of data.lines) {
    const state = draft.lines && draft.lines[line.id];
    if (!state) continue;
    const section = sectionFor(line);
    if (state.selected) setRadio(section, line.id, state.selected);
    section.querySelector('input[type=text]').value = state.other || '';
    section.querySelector('textarea').value = state.note || '';
  }
  for (const question of data.questions) {
    const state = draft.answers && draft.answers[question.id];
    if (!state) continue;
    const fieldset = document.getElementById(`question-${question.id}`);
    setChecked(fieldset, state.selected || []);
    fieldset.querySelector('textarea').value = state.note || '';
  }
}

form.innerHTML = data.lines.map(lineMarkup).join('') + questionsMarkup();
nav.innerHTML =
  data.lines.map((line) => `<a href="#line-${line.id}">${escapeHtml(line.id)}</a>`).join('') +
  (data.questions.length ? '<a href="#questions">Questions</a>' : '');

form.addEventListener('input', (event) => {
  if (event.target.matches('input[type=text]')) {
    event.target.closest('section').querySelector(`input[type=radio][value="${OTHER}"]`).checked =
      true;
  }
  changed();
});
form.addEventListener('change', changed);
form.addEventListener('submit', (event) => event.preventDefault());

for (const video of form.querySelectorAll('video')) {
  video.addEventListener('play', () => {
    form.querySelectorAll('video').forEach((other) => {
      if (other !== video) other.pause();
    });
  });
  if (video.closest('.region')) {
    video.addEventListener('timeupdate', () => {
      video.closest('.region').querySelector('output').textContent =
        `Camera ${time(Number(video.dataset.cameraStart) + video.currentTime)} s`;
    });
  }
}

form.addEventListener('click', (event) => {
  const button = event.target.closest('[data-mark]');
  if (!button) return;
  const section = button.closest('section');
  const video = section.querySelector('.region video');
  const input = section.querySelector('input[type=text]');
  const parts = input.value.split(DASH);
  const now = time(Number(video.dataset.cameraStart) + video.currentTime);
  input.value =
    button.dataset.mark === 'start'
      ? `${now} - ${(parts[1] || '').trim()}`
      : `${(parts[0] || '').trim()} - ${now}`;
  section.querySelector(`input[type=radio][value="${OTHER}"]`).checked = true;
  changed();
});

saveButton.addEventListener('click', async () => {
  saveButton.disabled = true;
  try {
    const choices = collect();
    statusLine.textContent = 'Saving...';
    const response = await fetch('/choices', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(choices),
    });
    if (!response.ok) {
      // Show the server's own reason (a 400 names the wrong field) so
      // a refused save is fixable from the page, not a bare status.
      const detail = (await response.text().catch(() => '')).trim().replace(/\.$/, '');
      throw new Error(
        detail
          ? `Save failed (${response.status}): ${detail}. Your choices are still on this page. Try again.`
          : `Save failed (${response.status}). Your choices are still on this page. Try again.`,
      );
    }
    dirty = false;
    try {
      localStorage.removeItem(draftKey);
    } catch {
      /* Nothing to remove without browser storage. */
    }
    statusLine.textContent = `All ${data.lines.length} lines saved`;
    statusLine.classList.remove('error');
  } catch (error) {
    statusLine.textContent = error.message;
    statusLine.classList.add('error');
  } finally {
    saveButton.disabled = false;
  }
});

async function restore() {
  saveButton.disabled = true;
  try {
    const response = await fetch('/choices.json', { cache: 'no-store' });
    if (!response.ok) throw new Error('Could not load saved choices. Reload before saving.');
    const saved = await response.json();
    const stale = applySaved(saved);
    if (stale.length) {
      statusLine.textContent =
        `Saved choices for line(s) ${stale.join(', ')} no longer match the current takes. ` +
        'Please reselect them before saving.';
      statusLine.classList.add('error');
    } else {
      statusLine.textContent = Object.keys(saved).length
        ? 'Saved choices loaded'
        : 'Current picks loaded';
    }
    try {
      const draft = JSON.parse(localStorage.getItem(draftKey) || 'null');
      if (draft) {
        applyDraft(draft);
        dirty = true;
        statusLine.textContent = 'Unsaved draft restored';
      }
    } catch {
      /* A draft that cannot be read is ignored. */
    }
    saveButton.disabled = false;
  } catch (error) {
    statusLine.textContent = error.message;
    statusLine.classList.add('error');
  }
}

window.addEventListener('beforeunload', (event) => {
  if (dirty) {
    event.preventDefault();
    event.returnValue = '';
  }
});
restore();
