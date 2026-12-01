const $ = (selector) => document.querySelector(selector);

const STAGE_LABELS = {
  waiting: 'Queued',
  video: 'Downloading video',
  audio: 'Getting audio',
  thumbnail: 'Saving thumbnail',
  merger: 'Muxing streams',
  extractaudio: 'Converting audio',
  videoconvertor: 'Converting video',
  thumbnailsconvertor: 'Converting thumbnail',
  metadata: 'Writing metadata',
  done: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

const AUDIO_FORMATS = [
  { value: 'm4a', title: 'M4A', note: 'Original AAC · no re-encode' },
  { value: 'mp3', title: 'MP3', note: '320 kbps · re-encoded' },
  { value: 'opus', title: 'Opus', note: 'Re-encoded · smallest' },
  { value: 'best', title: 'Keep original', note: 'Whatever YouTube serves' },
];

const THUMBNAIL_FORMATS = [
  { value: 'original', title: 'Original', note: 'Exactly as served' },
  { value: 'png', title: 'PNG', note: 'Lossless · opens anywhere' },
  { value: 'jpeg', title: 'JPEG', note: 'Lossy · smallest file' },
];

const state = {
  info: null,
  mode: 'video',
  height: 0,
  codec: '',
  audioFormat: 'm4a',
  thumbnailFormat: 'original',
  cards: new Map(),
};

/* ---------------- helpers ---------------- */

function bytes(value) {
  const number = Number(value) || 0;
  if (number < 1) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = number;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${unit === 0 || size >= 10 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`;
}

function clock(seconds) {
  const total = Math.round(Number(seconds) || 0);
  if (!total) return '';
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  const pad = (value) => String(value).padStart(2, '0');
  return hours ? `${hours}:${pad(minutes)}:${pad(rest)}` : `${minutes}:${pad(rest)}`;
}

function wait(seconds) {
  const total = Math.round(Number(seconds) || 0);
  if (!total) return '';
  if (total < 60) return `${total}s left`;
  return `${Math.floor(total / 60)}m ${total % 60}s left`;
}

function setLabel(button, text) {
  const span = button.querySelector('span');
  if (span) span.textContent = text;
  else button.textContent = text;
}

function showLookupError(message) {
  const line = $('#lookup-error');
  line.textContent = message;
  line.hidden = !message;
  if (message) {
    line.style.animation = 'none';
    void line.offsetWidth;
    line.style.animation = '';
  }
}

/* ---------------- startup ---------------- */

init();

function init() {
  setupMotion();
  setupNav();

  $('#lookup-form').addEventListener('submit', (event) => {
    event.preventDefault();
    lookup();
  });

  $('#paste-button').addEventListener('click', async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text.trim()) {
        $('#url-input').value = text.trim();
        lookup();
      }
    } catch {
      $('#url-input').focus();
      showLookupError('Your browser blocked clipboard access — paste with Ctrl+V instead.');
    }
  });

  document.querySelectorAll('.mode').forEach((button) => {
    button.addEventListener('click', () => setMode(button.dataset.mode));
  });

  $('#codec-select').addEventListener('change', () => {
    state.codec = $('#codec-select').value;
    renderQualityNote();
  });

  $('#download-button').addEventListener('click', startDownload);
  $('#jobs').addEventListener('click', onJobAction);
  window.addEventListener('resize', () => moveGlide());
  $('#support-form').addEventListener('submit', saveSupportLink);

  loadHealth();
  refreshJobs();
  setInterval(refreshJobs, 1000);
}

/* ---------------- motion ---------------- */

function setupMotion() {
  document.documentElement.classList.add('motion');

  const items = [...document.querySelectorAll('.reveal')];
  if (!('IntersectionObserver' in window)) {
    items.forEach((item) => item.classList.add('is-visible'));
    return;
  }

  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add('is-visible');
        observer.unobserve(entry.target);
      }
    },
    { rootMargin: '0px 0px -6% 0px', threshold: 0.06 },
  );

  items.forEach((item) => observer.observe(item));
}

function setupNav() {
  const nav = $('.nav');
  const onScroll = () => nav.classList.toggle('is-stuck', window.scrollY > 6);
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  if (!('IntersectionObserver' in window)) return;
  const links = [...document.querySelectorAll('[data-nav]')];
  const sections = links
    .map((link) => document.querySelector(link.getAttribute('href')))
    .filter(Boolean);

  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        links.forEach((link) => {
          link.classList.toggle('is-current', link.getAttribute('href') === `#${entry.target.id}`);
        });
      }
    },
    { rootMargin: '-40% 0px -55% 0px' },
  );

  sections.forEach((section) => observer.observe(section));
}

/** Slide the gradient pill under the active tab with a real measurement. */
function moveGlide(attempt = 0) {
  const active = document.querySelector('.mode.is-active');
  const glide = $('.tab-glide');
  if (!active || !glide) return;
  const parent = active.parentElement;
  if (parent.getBoundingClientRect().width === 0) {
    if (attempt < 4) requestAnimationFrame(() => moveGlide(attempt + 1));
    return;
  }
  const target = active.getBoundingClientRect();
  const base = parent.getBoundingClientRect();
  glide.style.width = `${target.width}px`;
  glide.style.transform = `translateX(${target.left - base.left - parent.clientLeft}px)`;
}

/* ---------------- health ---------------- */

async function loadHealth() {
  const pill = $('#tools-pill');
  try {
    const response = await fetch('/api/health');
    const health = await response.json();
    if (health.outDir) $('#out-dir').textContent = health.outDir;
    if (health.revealLabel) {
      document.querySelectorAll('[data-act="reveal"]').forEach((button) => {
        button.textContent = health.revealLabel;
      });
    }
    if (health.supportUrl) {
      document.querySelectorAll('[data-support]').forEach((link) => {
        link.href = health.supportUrl;
      });
    }
    if (health.ok) {
      pill.dataset.state = 'ok';
      $('#tools-text').textContent = `yt-dlp ${health.ytdlp?.version || ''} · ffmpeg ready`;
    } else if (health.broken) {
      // Both tools are present but yt-dlp will not run — say why instead of
      // "missing", which would send someone looking for the wrong problem.
      pill.dataset.state = 'bad';
      $('#tools-text').textContent = 'yt-dlp cannot run';
      $('#download-button').disabled = true;
      showLookupError(health.broken);
    } else {
      pill.dataset.state = 'bad';
      $('#tools-text').textContent = `Missing ${health.missing.join(' + ')} — run npm run yt:setup`;
      $('#download-button').disabled = true;
      showLookupError('yt-dlp and ffmpeg are missing. Run "node youtube/setup.js" in a terminal, then reload.');
    }
  } catch {
    pill.dataset.state = 'bad';
    $('#tools-text').textContent = 'Local server unreachable';
  }
}

/* ---------------- support link ---------------- */

async function saveSupportLink(event) {
  event.preventDefault();
  const input = $('#support-url');
  const status = $('#support-status');
  const value = input.value.trim();

  status.dataset.state = '';
  status.textContent = 'Saving…';
  try {
    const response = await fetch('/api/support', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: value }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not save that link');
    document.querySelectorAll('[data-support]').forEach((link) => {
      link.href = data.supportUrl;
    });
    status.dataset.state = 'ok';
    status.textContent = 'Saved. Every milk button now points there.';
  } catch (error) {
    status.dataset.state = 'bad';
    status.textContent = error.message;
  }
}

/* ---------------- lookup ---------------- */

async function lookup() {
  const url = $('#url-input').value.trim();
  if (!url) {
    showLookupError('Paste a video link first.');
    return;
  }
  const button = $('#fetch-button');
  button.disabled = true;
  setLabel(button, 'Fetching…');
  showLookupError('');
  try {
    const response = await fetch('/api/info', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not read that video');
    renderResult(data);
  } catch (error) {
    showLookupError(error.message);
  } finally {
    button.disabled = false;
    setLabel(button, 'Fetch video');
  }
}

/* ---------------- result ---------------- */

function renderResult(info) {
  state.info = info;
  state.height = 0;
  state.codec = '';
  state.audioFormat = 'm4a';
  state.thumbnailFormat = 'original';

  const result = $('#result');
  result.hidden = false;
  result.classList.remove('is-entering');
  void result.offsetWidth;
  result.classList.add('is-entering');

  $('#thumb-img').src = info.thumbnail ? `/api/thumb?u=${encodeURIComponent(info.thumbnail)}` : '';
  $('#thumb-badge').textContent = info.isLive ? 'LIVE' : info.maxHeight ? `${info.maxHeight}p` : 'audio';
  $('#video-title').textContent = info.title;
  $('#video-uploader').textContent = info.uploader || 'Unknown channel';

  const duration = $('#video-duration');
  duration.textContent = info.isLive ? 'Live now' : clock(info.duration);
  duration.hidden = !duration.textContent;

  const best = info.heights[0];
  const formats = $('#video-formats');
  formats.textContent = best
    ? `up to ${best.height}p${best.fps >= 50 ? best.fps : ''} · ${info.heights.length} qualities`
    : 'audio only';
  formats.hidden = false;

  const note = $('#video-note');
  if (info.isLive) {
    note.textContent = 'This is a live stream — yt-dlp records from here on.';
    note.hidden = false;
  } else {
    note.hidden = true;
  }

  renderQualityGrid(info);
  renderAudioGrid();
  renderThumbnailGrid(info);
  setMode('video');
  moveGlide();
}

function renderQualityGrid(info) {
  const grid = $('#quality-grid');
  grid.replaceChildren();
  const best = info.heights[0];

  grid.append(
    qualityButton({
      height: 0,
      title: 'Best',
      note: best ? `${best.height}p${best.fps >= 50 ? ` ${best.fps}fps` : ''}` : 'automatic',
      active: true,
    }),
  );

  for (const option of info.heights) {
    grid.append(
      qualityButton({
        height: option.height,
        title: `${option.height}p${option.note ? ` ${option.note}` : ''}`,
        note: [option.fps >= 50 ? `${option.fps}fps` : '', option.bytes ? bytes(option.bytes) : '']
          .filter(Boolean)
          .join(' · '),
        active: false,
      }),
    );
  }
}

function qualityButton({ height, title, note, active }) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `quality${active ? ' is-active' : ''}`;
  button.dataset.height = String(height);

  const label = document.createElement('span');
  label.textContent = title;
  button.append(label);

  if (note) {
    const sub = document.createElement('small');
    sub.textContent = note;
    button.append(sub);
  }

  button.addEventListener('click', () => {
    state.height = height;
    document.querySelectorAll('#quality-grid .quality').forEach((entry) => {
      entry.classList.toggle('is-active', entry === button);
    });
    renderCodecSelect();
    renderQualityNote();
    updateDownloadLabel();
  });

  return button;
}

function selectedHeight() {
  const info = state.info;
  if (!info?.heights?.length) return null;
  return info.heights.find((entry) => entry.height === state.height) || info.heights[0];
}

/** Codec list for the chosen resolution, with the bitrate each one really carries. */
function renderCodecSelect() {
  const select = $('#codec-select');
  const target = selectedHeight();
  const codecs = target?.codecs || [];
  const values = { 'H.264': 'h264', VP9: 'vp9', AV1: 'av1' };

  const best = codecs
    .slice()
    .sort((a, b) => b.mbps - a.mbps)
    .map((codec) => `${codec.name} ${codec.mbps} Mbps`)
    .join(' · ');

  const choices = [{ value: '', label: best ? `Best — ${best}` : 'Best available' }];
  for (const codec of codecs) {
    const value = values[codec.name];
    if (!value) continue;
    choices.push({ value, label: `${codec.name}${codec.mbps ? ` — ${codec.mbps} Mbps` : ''}` });
  }

  select.replaceChildren(
    ...choices.map((choice) => {
      const option = document.createElement('option');
      option.value = choice.value;
      option.textContent = choice.label;
      return option;
    }),
  );

  if (!choices.some((choice) => choice.value === state.codec)) state.codec = '';
  select.value = state.codec;
}

function renderQualityNote() {
  const note = $('#quality-note');
  const target = selectedHeight();
  if (!target) {
    note.textContent = '';
    return;
  }
  const audio = state.info?.audioFormats?.[0];
  const parts = [
    `${target.height}p${target.fps >= 50 ? target.fps : ''}`,
    target.codecs.map((codec) => `${codec.name} ${codec.mbps} Mbps`).join(' / '),
    audio ? `audio ${audio.ext.toUpperCase()} ${Math.round(audio.abr)} kbps` : '',
    'copied, not re-encoded',
  ].filter(Boolean);
  note.textContent = parts.join(' · ');
}

function renderAudioGrid() {
  const grid = $('#audio-grid');
  grid.replaceChildren();

  for (const format of AUDIO_FORMATS) {
    const button = qualityButton({
      height: 0,
      title: format.title,
      note: format.note,
      active: format.value === state.audioFormat,
    });
    button.addEventListener('click', () => {
      state.audioFormat = format.value;
      grid.querySelectorAll('.quality').forEach((entry) => entry.classList.remove('is-active'));
      button.classList.add('is-active');
      updateDownloadLabel();
    });
    grid.append(button);
  }
}

function renderThumbnailGrid(info) {
  const grid = $('#thumbnail-grid');
  grid.replaceChildren();

  for (const format of THUMBNAIL_FORMATS) {
    const button = qualityButton({
      height: 0,
      title: format.title,
      note: format.note,
      active: format.value === state.thumbnailFormat,
    });
    button.addEventListener('click', () => {
      state.thumbnailFormat = format.value;
      grid.querySelectorAll('.quality').forEach((entry) => entry.classList.remove('is-active'));
      button.classList.add('is-active');
      updateThumbNote();
    });
    grid.append(button);
  }

  updateThumbNote();
}

function updateThumbNote() {
  const text = {
    original:
      'Saved exactly as YouTube serves it — full size, no re-compression. Usually a WebP; Preview, Quick Look and every browser open it.',
    png: 'Converted losslessly from YouTube’s own file. Bigger, pixel-identical, and it opens in absolutely anything.',
    jpeg: 'Re-compressed to JPEG. The smallest file — and the only option that throws detail away.',
  };
  $('#thumb-note').textContent = text[state.thumbnailFormat] || text.original;
}

function setMode(mode) {
  state.mode = mode;
  document.querySelectorAll('.mode').forEach((button) => {
    button.classList.toggle('is-active', button.dataset.mode === mode);
  });
  $('#panel-video').hidden = mode !== 'video';
  $('#panel-audio').hidden = mode !== 'audio';
  $('#panel-thumbnail').hidden = mode !== 'thumbnail';
  updateDownloadLabel();
  if (mode === 'video') {
    renderCodecSelect();
    renderQualityNote();
  }
  moveGlide();
}

function updateDownloadLabel() {
  const button = $('#download-button');
  if (state.mode === 'video') {
    setLabel(button, state.height ? `Download ${state.height}p` : 'Download best quality');
  } else if (state.mode === 'audio') {
    setLabel(button, `Download ${state.audioFormat === 'best' ? 'audio' : state.audioFormat.toUpperCase()}`);
  } else {
    setLabel(button, 'Save thumbnail');
  }
}

/* ---------------- starting a download ---------------- */

async function startDownload() {
  const info = state.info;
  if (!info) return;

  const payload = {
    url: info.webpageUrl || $('#url-input').value.trim(),
    videoId: info.id,
    title: info.title,
    uploader: info.uploader,
    mode: state.mode,
    height: state.mode === 'video' ? state.height : 0,
    codec: state.mode === 'video' ? state.codec : '',
    audioFormat: state.audioFormat,
    thumbnailFormat: state.thumbnailFormat,
    thumbnail:
      state.mode === 'thumbnail'
        ? true
        : state.mode === 'audio'
          ? $('#opt-thumb-audio').checked
          : $('#opt-thumb').checked,
    audioToo: state.mode === 'video' && $('#opt-audio-too').checked,
    playlist: $('#opt-playlist').checked,
    cookies: $('#cookies-select').value,
  };

  const button = $('#download-button');
  button.disabled = true;
  setLabel(button, 'Starting…');
  try {
    const response = await fetch('/api/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not start the download');
    setLabel(button, 'Added to queue ✓');
    await refreshJobs();
    setTimeout(() => {
      updateDownloadLabel();
      button.disabled = false;
    }, 1500);
  } catch (error) {
    showLookupError(error.message);
    updateDownloadLabel();
    button.disabled = false;
  }
}

/* ---------------- job list ---------------- */

async function refreshJobs() {
  try {
    const response = await fetch('/api/jobs');
    if (!response.ok) return;
    const data = await response.json();
    renderJobs(data.jobs || []);
    if (data.outDir && $('#out-dir').textContent === '…') $('#out-dir').textContent = data.outDir;
  } catch {
    /* the server is restarting; the next tick will catch up */
  }
}

function renderJobs(jobs) {
  const container = $('#jobs');
  const seen = new Set();

  for (const job of jobs) {
    seen.add(job.id);
    let card = state.cards.get(job.id);
    if (!card) {
      card = createCard(job);
      state.cards.set(job.id, card);
      container.prepend(card);
    }
    updateCard(card, job);
  }

  for (const [id, card] of [...state.cards]) {
    if (!seen.has(id)) {
      card.remove();
      state.cards.delete(id);
    }
  }

  $('#queue-empty').hidden = jobs.length > 0;
  const running = jobs.filter((job) => job.status === 'running' || job.status === 'queued').length;
  $('#queue-count').textContent = jobs.length ? `${running} active · ${jobs.length} total` : '';
}

function createCard(job) {
  const card = document.createElement('article');
  card.className = 'job';
  card.dataset.id = job.id;
  card.innerHTML = `
    <div class="job-head">
      <div class="job-title">
        <span class="badge"></span>
        <div>
          <p class="job-name"></p>
          <p class="job-sub"></p>
        </div>
      </div>
      <div class="job-actions">
        <button class="btn ghost tiny" data-act="reveal" type="button" hidden>Show in Finder</button>
        <button class="btn ghost tiny" data-act="cancel" type="button">Cancel</button>
        <button class="btn ghost tiny" data-act="dismiss" type="button" hidden>Dismiss</button>
      </div>
    </div>
    <div class="bar"><div class="bar-fill"></div></div>
    <div class="job-foot"><span class="stage"></span><span class="detail"></span></div>
    <div class="files"></div>
    <p class="job-error" hidden></p>
  `;

  card.refs = {
    badge: card.querySelector('.badge'),
    name: card.querySelector('.job-name'),
    sub: card.querySelector('.job-sub'),
    bar: card.querySelector('.bar-fill'),
    stage: card.querySelector('.stage'),
    detail: card.querySelector('.detail'),
    files: card.querySelector('.files'),
    error: card.querySelector('.job-error'),
    cancel: card.querySelector('[data-act="cancel"]'),
    dismiss: card.querySelector('[data-act="dismiss"]'),
    reveal: card.querySelector('[data-act="reveal"]'),
  };
  return card;
}

function updateCard(card, job) {
  const { refs } = card;
  card.dataset.status = job.status;

  refs.badge.textContent = job.mode === 'video' ? 'video' : job.mode === 'audio' ? 'audio' : 'thumb';
  refs.badge.dataset.kind = job.mode;

  refs.name.textContent = job.title;
  const details = [job.uploader, describeOptions(job.options)].filter(Boolean);
  refs.sub.textContent = details.join(' · ');

  const percent = job.status === 'done' ? 100 : job.percent || 0;
  refs.bar.style.width = `${percent}%`;

  refs.stage.textContent =
    job.status === 'running' || job.status === 'queued'
      ? STAGE_LABELS[job.stage] || job.stage
      : STAGE_LABELS[job.status] || job.status;

  refs.detail.textContent = describeProgress(job);

  const finished = job.status === 'done' || job.status === 'error' || job.status === 'cancelled';
  refs.cancel.hidden = finished;
  refs.dismiss.hidden = !finished;
  refs.reveal.hidden = job.status !== 'done';

  const signature = job.files.map((file) => `${file.name}:${file.bytes}`).join('|');
  if (card.dataset.filesSignature !== signature) {
    card.dataset.filesSignature = signature;
    refs.files.replaceChildren(...job.files.map((file) => fileChip(job, file)));
  }

  refs.error.hidden = !job.error;
  refs.error.textContent = job.error || '';
}

function describeOptions(options = {}) {
  if (options.mode === 'video') {
    const parts = [options.height ? `${options.height}p` : 'best available'];
    if (options.codec) parts.push(options.codec === 'h264' ? 'H.264' : options.codec.toUpperCase());
    if (options.audioToo) parts.push('+ MP3');
    if (options.thumbnail) parts.push(`+ thumbnail${options.thumbnailFormat === 'original' ? '' : ` (${options.thumbnailFormat})`}`);
    return parts.join(' ');
  }
  if (options.mode === 'audio') {
    const parts = [options.audioFormat === 'best' ? 'original audio' : options.audioFormat.toUpperCase()];
    if (options.thumbnail) parts.push('+ thumbnail');
    return parts.join(' ');
  }
  return `thumbnail · ${options.thumbnailFormat || 'original'}`;
}

function describeProgress(job) {
  if (job.status === 'queued') return 'Waiting for the current download';
  if (job.status === 'cancelled') return 'Stopped';
  if (job.status === 'error') return 'Nothing was saved';
  if (job.status === 'done') {
    const total = job.files.reduce((sum, file) => sum + (file.bytes || 0), 0);
    return `${job.files.length} file${job.files.length === 1 ? '' : 's'} · ${bytes(total)}`;
  }
  const pieces = [];
  if (job.total > 0) pieces.push(`${bytes(job.downloaded)} of ${bytes(job.total)}`);
  else if (job.downloaded > 0) pieces.push(bytes(job.downloaded));
  if (job.speed > 0) pieces.push(`${bytes(job.speed)}/s`);
  if (job.eta > 0) pieces.push(wait(job.eta));
  else pieces.push(`${Math.round(job.percent)}%`);
  return pieces.join(' · ');
}

function fileChip(job, file) {
  const chip = document.createElement('a');
  chip.className = 'file-chip';
  chip.href = `/api/jobs/${job.id}/file?name=${encodeURIComponent(file.name)}`;
  chip.setAttribute('download', file.name);
  chip.title = file.name;

  const ext = document.createElement('span');
  ext.className = 'ext';
  ext.textContent = (file.name.split('.').pop() || 'file').toUpperCase().slice(0, 4);
  chip.append(ext);

  if (file.label && file.label !== job.title) {
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = file.label;
    chip.append(name);
  }

  const size = document.createElement('span');
  size.className = 'size';
  size.textContent = bytes(file.bytes);
  chip.append(size);

  return chip;
}

async function onJobAction(event) {
  const button = event.target.closest('button[data-act]');
  if (!button) return;
  const card = button.closest('.job');
  const id = card?.dataset.id;
  if (!id) return;

  const action = button.dataset.act;
  button.disabled = true;
  try {
    if (action === 'cancel') {
      await fetch(`/api/jobs/${id}/cancel`, { method: 'POST' });
    } else if (action === 'dismiss') {
      await fetch(`/api/jobs/${id}`, { method: 'DELETE' });
    } else if (action === 'reveal') {
      const response = await fetch(`/api/jobs/${id}/reveal`, { method: 'POST' });
      const data = await response.json().catch(() => ({}));
      // A server in a sandbox cannot open Finder. Say where the file is instead
      // of leaving the click with no effect.
      if (!response.ok || !data.ok) {
        card.refs.error.hidden = false;
        card.refs.error.textContent = data.error
          || `Finder could not be opened here — the file is in ${data.outDir || 'the app’s download folder'}`;
      }
    }
    await refreshJobs();
  } finally {
    button.disabled = false;
  }
}
