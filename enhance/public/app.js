/* Lumen Enhance — the page. Plain DOM, no framework, no build step. */

const $ = (id) => document.getElementById(id);

const state = {
  user: null,
  plans: [],
  sources: [],
  source: null,
  jobs: [],
  settings: {
    upscale: 2,
    fps: 60,
    interp: 'mci',
    denoise: 1,
    sharpen: 1,
    quality: 'high',
    audio: true,
  },
  compare: 'wipe',
  playing: false,
  loop: true,
  sound: false,
  authTab: 'login',
  healthOk: false,
};

const stage = $('stage');
const before = $('video-before');
const after = $('video-after');
const divider = $('divider');
const seek = $('seek');

// ---------------------------------------------------------------- helpers

async function api(path, options = {}) {
  const init = { credentials: 'same-origin', ...options };
  if (options.body) init.headers = { 'content-type': 'application/json', ...(options.headers || {}) };
  const response = await fetch(path, init);
  const text = await response.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = {};
  }
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function clock(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function bytes(size) {
  if (!size) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = size;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value < 10 && unit > 0 ? 1 : 0)} ${units[unit]}`;
}

function duration(seconds) {
  if (!seconds) return '?';
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)} s`;
  return `${Math.floor(seconds / 60)} min ${Math.round(seconds % 60)} s`;
}

let toastTimer = null;
function toast(message, tone = '') {
  const node = $('toast');
  node.textContent = message;
  node.dataset.tone = tone;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.hidden = true;
  }, 4200);
}

// ---------------------------------------------------------------- plan maths

function plan() {
  if (state.user) return state.user;
  return { plan: 'free', planName: 'Free', maxUpscale: 2, maxHeight: 1080, interpolators: ['blend', 'dup'], minutesLeft: 0 };
}

/** Mirrors targetSize() in lib/pipeline.js, so the preview never lies. */
function targetSize(info, upscale, maxHeight) {
  const width = Number(info?.width) || 1920;
  const height = Number(info?.height) || 1080;
  let outHeight = height * upscale;
  let outWidth = width * upscale;
  if (outHeight > maxHeight) {
    const shrink = maxHeight / outHeight;
    outHeight *= shrink;
    outWidth *= shrink;
  }
  const even = (value) => Math.max(2, Math.round(value / 2) * 2);
  return { width: even(outWidth), height: even(outHeight) };
}

/** Mirrors buildChain() + estimateSeconds(), for the live readout. */
function preview({ limitSeconds = 0 } = {}) {
  const info = state.source?.info || {};
  const settings = state.settings;
  const sourceFps = Number(info.fps) || 30;
  const size = targetSize(info, Math.min(settings.upscale, plan().maxUpscale), plan().maxHeight);
  const boosted = settings.fps > 0 && settings.fps > sourceFps + 0.5;
  const outFps = boosted ? settings.fps : Math.round(sourceFps * 100) / 100;
  const total = Number(info.duration) || 0;
  const seconds = limitSeconds > 0 && total > 0 ? Math.min(limitSeconds, total) : total;

  // Same model as estimateSeconds() in lib/pipeline.js, measured on this Mac.
  const mp = (size.width * size.height) / 1e6;
  let perFrame = 0.4 + mp * 3;
  if (boosted) perFrame += mp * (settings.interp === 'mci' ? 90 : settings.interp === 'blend' ? 1.5 : 0);
  if (settings.denoise >= 3) perFrame += mp * 100;
  const presetFactor = { draft: 0.85, high: 1.05, max: 1.6 }[settings.quality] || 1;
  const estimate = Math.max(1, Math.round((seconds * outFps * perFrame * presetFactor) / 1000));

  return { size, outFps, boosted, seconds, estimate, sourceFps };
}

// ---------------------------------------------------------------- boot

async function boot() {
  bindPicker();
  bindStage();
  bindSettings();
  bindAccount();
  bindKeys();
  await Promise.allSettled([loadHealth(), loadPlans(), loadMe(), loadSources()]);
  await refreshJobs({ quiet: true });
  updateReadout();
  after.style.display = 'none';
  divider.style.display = 'none';
}

async function loadHealth() {
  try {
    const health = await api('/api/health');
    state.healthOk = Boolean(health.ok);
    const pill = $('tools-pill');
    if (health.ok) {
      pill.dataset.state = 'ok';
      $('tools-text').textContent = `ffmpeg ${health.ffmpeg?.version || ''} ready`;
    } else {
      pill.dataset.state = 'bad';
      $('tools-text').textContent = `Missing: ${health.missing.join(', ')}`;
    }
    updateReadout();
  } catch (error) {
    state.healthOk = false;
    $('tools-pill').dataset.state = 'bad';
    $('tools-text').textContent = 'Server not reachable';
    $('render-preview').disabled = true;
    $('render-full').disabled = true;
    toast(error.message, 'bad');
  }
}

/** Every clip on disk, so a render can be compared even after a reload. */
async function loadSources() {
  try {
    const { sources } = await api('/api/sources');
    state.sources = Array.isArray(sources) ? sources : [];
  } catch {
    /* the picker is still usable without the list */
  }
}

async function loadPlans() {
  try {
    const { plans } = await api('/api/plans');
    state.plans = plans;
    renderPlans();
  } catch {
    /* the sheet will just show nothing */
  }
}

async function loadMe() {
  try {
    const { user } = await api('/api/me');
    state.user = user;
    renderAccount();
    applyPlanLimits();
    updateReadout();
  } catch {
    /* signed out is a fine state to be in */
  }
}

// ---------------------------------------------------------------- picker

function bindPicker() {
  const input = $('file-input');
  const drop = $('dropzone');

  drop.addEventListener('click', () => input.click());
  drop.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      input.click();
    }
  });

  input.addEventListener('change', () => {
    if (input.files?.[0]) upload(input.files[0]);
    input.value = '';
  });

  for (const type of ['dragenter', 'dragover']) {
    drop.addEventListener(type, (event) => {
      event.preventDefault();
      drop.classList.add('is-over');
    });
  }
  for (const type of ['dragleave', 'drop']) {
    drop.addEventListener(type, (event) => {
      event.preventDefault();
      drop.classList.remove('is-over');
    });
  }
  drop.addEventListener('drop', (event) => {
    const file = event.dataTransfer?.files?.[0];
    if (file) upload(file);
  });

  $('sample-button').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    button.textContent = 'Building the sample clip…';
    try {
      const { source } = await api('/api/sources/sample', { method: 'POST' });
      useSource(source);
    } catch (error) {
      toast(error.message, 'bad');
    } finally {
      button.disabled = false;
      button.textContent = 'Use the generated sample clip';
    }
  });

  $('change-button').addEventListener('click', () => input.click());
  $('render-again').addEventListener('click', () => startRender(0));
}

function upload(file) {
  const bar = $('upload-bar');
  const fill = $('upload-fill');
  const label = $('upload-text');
  bar.hidden = false;
  fill.style.width = '0%';
  label.textContent = `Uploading ${file.name}…`;

  const xhr = new XMLHttpRequest();
  xhr.open('POST', `/api/sources/upload?name=${encodeURIComponent(file.name)}`);
  xhr.setRequestHeader('content-type', file.type || 'application/octet-stream');

  xhr.upload.addEventListener('progress', (event) => {
    if (!event.lengthComputable) return;
    const percent = Math.round((event.loaded / event.total) * 100);
    fill.style.width = `${percent}%`;
    label.textContent = `Uploading ${file.name} — ${percent}% (${bytes(event.loaded)} of ${bytes(event.total)})`;
  });

  xhr.addEventListener('load', () => {
    bar.hidden = true;
    let data = {};
    try {
      data = JSON.parse(xhr.responseText || '{}');
    } catch {
      data = {};
    }
    if (xhr.status >= 200 && xhr.status < 300 && data.source) {
      useSource(data.source);
    } else {
      toast(data.error || `Upload failed (${xhr.status})`, 'bad');
    }
  });

  xhr.addEventListener('error', () => {
    bar.hidden = true;
    toast('Upload failed — is the server still running?', 'bad');
  });

  xhr.send(file);
}

function useSource(source) {
  state.source = source;
  // Keep the list in step, so Compare finds it without another round trip.
  state.sources = [source, ...state.sources.filter((entry) => entry.id !== source.id)];
  const info = source.info || {};

  $('picker').hidden = true;
  $('workspace').hidden = false;
  $('source-name').textContent = source.name;
  $('source-info').textContent = `${info.width}×${info.height} · ${Math.round(info.fps)} fps · ${duration(info.duration)} · ${bytes(source.bytes)}`;

  stage.style.setProperty('--ar', `${info.width || 16} / ${info.height || 9}`);
  stage.style.setProperty('--ar-split', `${(info.width || 16) * 2} / ${info.height || 9}`);
  stage.style.setProperty('--split', '50%');
  seek.value = '0';
  $('time').textContent = `0:00 / ${clock(info.duration)}`;

  before.src = source.url;
  before.load();

  after.removeAttribute('src');
  after.dataset.url = '';
  after.load();
  after.style.display = 'none';
  divider.style.display = 'none';
  $('stage-empty').hidden = false;

  state.playing = false;
  updatePlayButton();
  updateReadout();

  // If this clip was already enhanced, show that render straight away.
  const done = state.jobs
    .filter((job) => job.sourceId === source.id && job.status === 'done' && job.output)
    .sort((a, b) => b.finishedAt - a.finishedAt)[0];
  if (done) setAfter(done);

  $('workspace').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// ---------------------------------------------------------------- settings

function bindSettings() {
  for (const id of ['upscale', 'fps', 'denoise', 'sharpen']) {
    $(id).addEventListener('click', (event) => {
      const button = event.target.closest('button[data-value]');
      if (!button || button.classList.contains('is-locked')) return;
      state.settings[id] = Number(button.dataset.value);
      for (const sibling of $(id).querySelectorAll('button')) sibling.classList.toggle('is-active', sibling === button);
      updateReadout();
    });
  }

  $('interp').addEventListener('change', (event) => {
    state.settings.interp = event.target.value;
    updateReadout();
  });

  $('quality').addEventListener('change', (event) => {
    state.settings.quality = event.target.value;
    updateReadout();
  });

  $('audio').addEventListener('change', (event) => {
    state.settings.audio = event.target.checked;
  });

  $('render-preview').addEventListener('click', () => startRender(12));
  $('render-full').addEventListener('click', () => startRender(0));
}

/** Mark what the current plan will not allow, before the user asks for it. */
function applyPlanLimits() {
  const current = plan();
  for (const button of $('upscale').querySelectorAll('button')) {
    const locked = Number(button.dataset.value) > current.maxUpscale;
    button.classList.toggle('is-locked', locked);
    button.disabled = locked;
    if (locked) button.classList.remove('is-active');
  }
  for (const option of $('interp').options) {
    option.disabled = !current.interpolators.includes(option.value);
  }
  if (!current.interpolators.includes(state.settings.interp)) {
    state.settings.interp = current.interpolators[0];
    $('interp').value = state.settings.interp;
  }
  if (state.settings.upscale > current.maxUpscale) {
    state.settings.upscale = current.maxUpscale;
    for (const button of $('upscale').querySelectorAll('button')) {
      button.classList.toggle('is-active', Number(button.dataset.value) === state.settings.upscale);
    }
  }
  const maxOption = $('quality').querySelector('option[value="max"]');
  maxOption.disabled = current.plan === 'free';
  if (maxOption.disabled && $('quality').value === 'max') {
    state.settings.quality = 'high';
    $('quality').value = 'high';
  }

  const note = $('plan-note');
  if (!state.user) {
    note.hidden = false;
    note.textContent = 'Sign in to render — the demo account is one click away in the corner.';
  } else if (current.plan === 'free') {
    note.hidden = false;
    note.textContent = `Free plan: up to ${current.maxUpscale}× and ${current.minutesLeft.toFixed(1)} min left this month. Frame blending only — motion compensated interpolation is on Pro.`;
  } else {
    note.hidden = true;
  }
}

function updateReadout() {
  const line = $('output-line');
  const sourceSeconds = Number(state.source?.info?.duration) || 0;
  const buildable = state.healthOk && Boolean(state.source);

  $('render-full').disabled = !buildable;
  $('render-preview').hidden = !(sourceSeconds > 12.5);
  $('render-preview').disabled = !buildable || !(sourceSeconds > 12.5);

  if (!state.source) {
    line.textContent = 'Pick a video to see what the render will be.';
    return;
  }
  const built = preview();
  const bits = [
    `${built.size.width} × ${built.size.height}`,
    built.boosted ? `${built.outFps} fps (from ${Math.round(built.sourceFps)})` : `${Math.round(built.outFps)} fps unchanged`,
    duration(built.seconds),
    `≈ ${duration(built.estimate)} to render`,
  ];
  line.textContent = bits.join(' · ');
}

// ---------------------------------------------------------------- render

async function startRender(limitSeconds) {
  if (!state.source) return;
  if (!state.user) {
    openAccount();
    return;
  }
  $('render-error').hidden = true;
  const buttons = [$('render-preview'), $('render-full'), $('render-again')];
  for (const button of buttons) button.disabled = true;  try {
    const { job } = await api('/api/jobs', {
      method: 'POST',
      body: JSON.stringify({
        sourceId: state.source.id,
        settings: { ...state.settings, limitSeconds },
      }),
    });
    state.jobs.unshift(job);
    renderJobs();
    ensurePolling();
    await loadMe();
  } catch (error) {
    $('render-error').textContent = error.message;
    $('render-error').hidden = false;
  } finally {
    $('render-preview').disabled = false;
    $('render-full').disabled = false;
    $('render-again').disabled = false;
    updateReadout();
  }
}

// ---------------------------------------------------------------- jobs

let pollTimer = null;

function ensurePolling() {
  if (pollTimer) return;
  pollTimer = setInterval(() => refreshJobs(), 900);
}

async function refreshJobs({ quiet = false } = {}) {
  try {
    const { jobs } = await api('/api/jobs');
    const recentlyDone = jobs.some(
      (job) => job.status === 'done' && Date.now() - job.finishedAt < 2000,
    );
    state.jobs = jobs;
    renderJobs();
    adoptFinished();
    if (recentlyDone) loadMe();
    if (!jobs.some((job) => job.status === 'queued' || job.status === 'running')) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  } catch (error) {
    if (!quiet) toast(error.message, 'bad');
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function renderJobs() {
  const list = $('jobs');
  const active = state.jobs.filter((job) => job.status === 'queued' || job.status === 'running').length;
  $('queue-count').textContent = state.jobs.length
    ? `${state.jobs.length} total${active ? ` · ${active} in progress` : ''}`
    : '';
  $('jobs-empty').hidden = state.jobs.length > 0;

  list.innerHTML = state.jobs.map(jobCard).join('');

  for (const button of list.querySelectorAll('[data-act]')) {
    button.addEventListener('click', () => jobAction(button.dataset.act, button.dataset.id));
  }
}

function jobCard(job) {
  const status = {
    queued: 'Waiting in the queue',
    running: `Rendering ${job.percent}% · ${job.speed || 0}× speed${job.eta ? ` · ${clock(job.eta)} left` : ''}`,
    done: `Done · ${job.render ? `${job.render.width}×${job.render.height} at ${job.render.fps} fps · ` : ''}${bytes(job.outputBytes)}`,
    error: job.error || 'Failed',
    cancelled: 'Cancelled',
  }[job.status] || job.status;

  const fill = job.status === 'done' ? 100 : job.percent;
  const actions = [
    job.status === 'done' ? `<button class="btn tiny ghost" data-act="compare" data-id="${job.id}">Compare</button>` : '',
    job.status === 'done' ? `<button class="btn tiny ghost" data-act="save" data-id="${job.id}">Save file</button>` : '',
    job.status === 'done' ? `<button class="btn tiny ghost" data-act="reveal" data-id="${job.id}">Finder</button>` : '',
    job.status === 'queued' || job.status === 'running'
      ? `<button class="btn tiny ghost" data-act="cancel" data-id="${job.id}">Cancel</button>`
      : `<button class="btn tiny ghost" data-act="remove" data-id="${job.id}">Remove</button>`,
  ].join('');

  return `
    <article class="job" data-status="${esc(job.status)}">
      <div class="job-head">
        <div class="job-title">
          <strong>${esc(job.sourceName)}</strong>
          <span class="muted">${esc(job.summary || 'preparing…')}</span>
        </div>
        <div class="job-actions">${actions}</div>
      </div>
      <div class="job-bar"><div class="job-fill" style="width: ${fill}%"></div></div>
      <div class="job-foot">
        <span>${esc(status)}</span>
        <span>${job.status === 'running' ? `${job.percent}%` : clock((job.finishedAt - job.createdAt) / 1000)}</span>
      </div>
      ${job.notes?.length ? `<p class="job-error">${esc(job.notes.join(' · '))}</p>` : ''}
    </article>`;
}

/**
 * Hand the render over as a download. A hidden frame, not an anchor click: the
 * browser saves the file and the page stays where it is. An anchor with
 * `download` is ignored whenever the browser prefers to show the file, which
 * used to replace the whole app with a bare video player.
 */
function saveFile(job) {
  if (!job.output) return;
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.src = `/api/media/${encodeURIComponent(job.output)}?download=1`;
  document.body.append(frame);
  setTimeout(() => frame.remove(), 60_000);
  toast(`Saving ${job.output} — check your Downloads folder`);
}

/** Make the render's own clip the one on the stage, so the pair actually matches. */
async function ensureSource(job) {
  if (state.source?.id === job.sourceId) return state.source;
  if (!state.sources.length) await loadSources();
  const source = state.sources.find((entry) => entry.id === job.sourceId);
  if (!source) {
    toast('The original clip for that render is gone — choose it again and re-render', 'bad');
    return null;
  }
  useSource(source);
  return source;
}

async function jobAction(action, id) {
  const job = state.jobs.find((entry) => entry.id === id);
  if (!job) return;
  try {
    if (action === 'compare') {
      // A render in the list may belong to a clip that is not on the stage yet,
      // and a comparison of two different videos is meaningless.
      if (!(await ensureSource(job))) return;
      setAfter(job);
      stage.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    if (action === 'save') {
      saveFile(job);
      return;
    }
    if (action === 'reveal') {
      const result = await api(`/api/jobs/${id}/reveal`, { method: 'POST' });
      // Always name the path: a server in a sandbox can launch `open` and still
      // not bring Finder forward, and then the path is what the user needs.
      if (result.ok) toast(`The file is at ${result.file}`);
      else toast(`Finder could not be opened here. The file is at ${result.file} — use Save file`, 'bad');
      return;
    }
    if (action === 'cancel') await api(`/api/jobs/${id}/cancel`, { method: 'POST' });
    if (action === 'remove') await api(`/api/jobs/${id}`, { method: 'DELETE' });
    await refreshJobs({ quiet: true });
    if (action === 'cancel') await loadMe();
  } catch (error) {
    toast(error.message, 'bad');
  }
}

/** The newest finished render of the clip on screen becomes the "after". */
function adoptFinished() {
  if (!state.source) return;
  const done = state.jobs
    .filter((job) => job.sourceId === state.source.id && job.status === 'done' && job.output)
    .sort((a, b) => b.finishedAt - a.finishedAt)[0];
  if (done) setAfter(done);
}

function setAfter(job) {
  if (!job?.output) return;
  if (state.source && job.sourceId !== state.source.id) return;
  const url = `/api/media/${job.output}`;
  if (after.dataset.url === url) return;
  const time = before.currentTime || 0;
  after.dataset.url = url;
  after.src = url;
  after.style.display = '';
  divider.style.display = '';
  $('stage-empty').hidden = true;
  after.addEventListener(
    'loadedmetadata',
    () => {
      if (time > 0) after.currentTime = Math.min(time, (after.duration || 0) - 0.05);
      if (state.playing) after.play().catch(() => {});
    },
    { once: true },
  );
}

// ---------------------------------------------------------------- stage

function master() {
  return after.dataset.url ? after : before;
}

function bindStage() {
  $('play').addEventListener('click', () => (state.playing ? pauseBoth() : playBoth()));

  $('loop').addEventListener('click', () => {
    state.loop = !state.loop;
    $('loop').classList.toggle('is-on', state.loop);
  });
  $('loop').classList.toggle('is-on', state.loop);

  $('sound').addEventListener('click', () => {
    state.sound = !state.sound;
    $('sound').classList.toggle('is-on', state.sound);
    before.muted = !state.sound;
    after.muted = !state.sound;
  });
  before.muted = true;
  after.muted = true;

  for (const button of document.querySelectorAll('[data-compare]')) {
    button.addEventListener('click', () => {
      state.compare = button.dataset.compare;
      stage.dataset.mode = state.compare;
      stage.removeAttribute('data-before');
      for (const sibling of document.querySelectorAll('[data-compare]')) {
        sibling.classList.toggle('is-active', sibling === button);
      }
    });
  }

  seek.addEventListener('input', () => {
    const target = master().duration || before.duration || 0;
    if (!target) return;
    const time = (Number(seek.value) / 1000) * target;
    before.currentTime = time;
    if (after.dataset.url) after.currentTime = time;
  });

  before.addEventListener('timeupdate', () => {
    if (state.playing) return;
    paintTime(before.currentTime);
  });
  after.addEventListener('timeupdate', () => {
    if (!state.playing) paintTime(after.currentTime);
  });

  for (const video of [before, after]) {
    video.addEventListener('ended', () => {
      if (!state.loop) return;
      before.currentTime = 0;
      after.currentTime = 0;
      playBoth();
    });
    video.addEventListener('play', () => {
      state.playing = true;
      updatePlayButton();
    });
    video.addEventListener('pause', () => {
      if (before.paused && after.paused) {
        state.playing = false;
        updatePlayButton();
      }
    });
    video.addEventListener('loadedmetadata', () => {
      if (video === before) paintTime(0);
    });
  }

  // Wipe dragging
  let dragging = false;
  const setSplit = (clientX) => {
    const rect = stage.getBoundingClientRect();
    const percent = ((clientX - rect.left) / rect.width) * 100;
    const clamped = Math.min(98, Math.max(2, percent));
    stage.style.setProperty('--split', `${clamped}%`);
    return clamped;
  };

  const release = () => {
    dragging = false;
    if (stage.__pointerId !== undefined && stage.hasPointerCapture?.(stage.__pointerId)) {
      stage.releasePointerCapture(stage.__pointerId);
    }
    stage.__pointerId = undefined;
    if (state.compare === 'toggle') stage.removeAttribute('data-before');
  };

  stage.addEventListener('pointerdown', (event) => {
    if (state.compare === 'toggle') {
      stage.dataset.before = 'true';
      return;
    }
    if (state.compare !== 'wipe') return;
    dragging = true;
    stage.__pointerId = event.pointerId;
    stage.setPointerCapture?.(event.pointerId);
    setSplit(event.clientX);
  });

  stage.addEventListener('pointermove', (event) => {
    if (dragging) setSplit(event.clientX);
  });

  stage.addEventListener('pointerup', release);
  stage.addEventListener('pointercancel', release);
  stage.addEventListener('pointerleave', () => {
    if (state.compare === 'toggle') stage.removeAttribute('data-before');
  });
}

function paintTime(time) {
  // The source is the timeline. An interpolated render is a hair shorter, and
  // a total that jumps by a second is worse than a rounded one.
  const total = before.duration || 0;
  $('time').textContent = `${clock(time)} / ${clock(total)}`;
  if (total > 0) seek.value = String(Math.round((Math.min(time, total) / total) * 1000));
}

function updatePlayButton() {
  const button = $('play');
  button.classList.toggle('is-playing', state.playing);
  button.setAttribute('aria-label', state.playing ? 'Pause' : 'Play');
  button.innerHTML = state.playing
    ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>'
    : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5l12 7-12 7z"/></svg>';
}

function playBoth() {
  if (!before.src) return;
  state.playing = true;
  updatePlayButton();
  const start = before.currentTime;
  if (after.dataset.url) after.currentTime = start;
  Promise.allSettled([before.play(), after.dataset.url ? after.play() : Promise.resolve()]).catch(() => {});
}

function pauseBoth() {
  state.playing = false;
  updatePlayButton();
  before.pause();
  after.pause();
}

/** Keep the two clips on the same frame while they play. */
function syncLoop() {
  if (!state.playing) return;
  const drift = Math.abs((after.currentTime || 0) - (before.currentTime || 0));
  if (after.dataset.url && drift > 0.06) after.currentTime = before.currentTime;
  paintTime(before.currentTime);
  requestAnimationFrame(syncLoop);
}

before.addEventListener('play', () => requestAnimationFrame(syncLoop));

function bindKeys() {
  document.addEventListener('keydown', (event) => {
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (!$('account-dialog').open) {
      if (event.code === 'Space') {
        event.preventDefault();
        state.playing ? pauseBoth() : playBoth();
      }
      if (event.code === 'ArrowRight' || event.code === 'ArrowLeft') {
        const step = event.code === 'ArrowRight' ? 1 : -1;
        const target = Math.max(0, Math.min((master().duration || 0), before.currentTime + step));
        seek.value = String(Math.round((target / (master().duration || 1)) * 1000));
        seek.dispatchEvent(new Event('input'));
      }
    }
    if (event.code === 'Escape' && $('account-dialog').open) $('account-dialog').close();
  });
}

// ---------------------------------------------------------------- account

function bindAccount() {
  $('account-chip').addEventListener('click', openAccount);
  $('sheet-close').addEventListener('click', () => $('account-dialog').close());

  for (const tab of document.querySelectorAll('[data-tab]')) {
    tab.addEventListener('click', () => {
      state.authTab = tab.dataset.tab;
      for (const sibling of document.querySelectorAll('[data-tab]')) {
        sibling.classList.toggle('is-active', sibling === tab);
      }
      $('auth-submit').textContent = state.authTab === 'signup' ? 'Create my account' : 'Sign in';
      $('auth-error').hidden = true;
    });
  }

  $('auth-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const email = $('auth-email').value.trim();
    const password = $('auth-password').value;
    $('auth-error').hidden = true;
    try {
      const { user } = await api(`/api/auth/${state.authTab}`, {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      });
      state.user = user;
      renderAccount();
      applyPlanLimits();
      updateReadout();
      toast(`Signed in as ${user.email}`, '');
      $('auth-password').value = '';
    } catch (error) {
      $('auth-error').textContent = error.message;
      $('auth-error').hidden = false;
    }
  });

  $('demo-button').addEventListener('click', async () => {
    try {
      const { user } = await api('/api/auth/demo', { method: 'POST' });
      state.user = user;
      renderAccount();
      applyPlanLimits();
      updateReadout();
      toast('Signed in to the demo account — Studio plan, 10 hours a month');
    } catch (error) {
      toast(error.message, 'bad');
    }
  });

  $('signout-button').addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
    state.user = null;
    renderAccount();
    applyPlanLimits();
    updateReadout();
    toast('Signed out');
  });

  $('licence-button').addEventListener('click', async () => {
    const note = $('licence-note');
    note.hidden = true;
    try {
      const { user } = await api('/api/licence', {
        method: 'POST',
        body: JSON.stringify({ key: $('licence-input').value.trim() }),
      });
      state.user = user;
      renderAccount();
      applyPlanLimits();
      updateReadout();
      toast(`Licence applied — you are on ${user.planName}`);
    } catch (error) {
      note.textContent = error.message;
      note.hidden = false;
    }
  });

  $('licence-note').addEventListener('click', () => {
    $('licence-note').hidden = true;
  });
}

function openAccount() {
  const dialog = $('account-dialog');
  renderAccount();
  if (!dialog.open) dialog.showModal();
}

function renderAccount() {
  const user = state.user;
  $('account-name').textContent = user ? user.email.split('@')[0] : 'Sign in';
  $('account-plan').hidden = !user;
  $('account-plan').textContent = user ? user.planName : '';
  $('signed-out').hidden = Boolean(user);
  $('signed-in').hidden = !user;

  if (!user) {
    renderPlans();
    return;
  }

  $('who-email').textContent = user.email;
  const renews = user.planRenewsAt
    ? ` · renews ${new Date(user.planRenewsAt).toLocaleDateString()}`
    : '';
  $('who-plan').textContent = `${user.planName} plan${user.demo ? ' (demo)' : ''}${renews}`;

  const used = Math.min(100, (user.minutesUsed / Math.max(1, user.monthlyMinutes)) * 100);
  $('usage-fill').style.width = `${user.minutesUsed > 0 ? Math.max(1.5, used) : 0}%`;
  $('usage-text').textContent = `${user.minutesUsed.toFixed(1)} of ${user.monthlyMinutes} minutes used this month · ${user.minutesLeft.toFixed(1)} left`;

  renderPlans();
}

function renderPlans() {
  const list = $('plan-list');
  const currentId = state.user?.plan || '';
  list.innerHTML = state.plans
    .map(
      (entry) => `
      <article class="plan-card" data-current="${entry.id === currentId}">
        <div class="plan-top">
          <strong>${esc(entry.name)}</strong>
          <span class="plan-price">${entry.price === 0 ? 'Free' : `$${entry.price}/month`}</span>
        </div>
        <p>${esc(entry.blurb)}</p>
        ${entry.id === currentId ? '<span class="plan-badge">Your plan</span>' : ''}
      </article>`,
    )
    .join('');
}

document.addEventListener('DOMContentLoaded', boot);
