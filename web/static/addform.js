// The Add Result tab: the form, what it files, and the fields that fill
// themselves in — the location fix, the weather line, the test log's preview,
// and the custom metadata rows.
//
// Filing is not always sending. With no connection the record goes to the
// outbox instead, which is why this module talks to outboxview.js rather than
// to the queue directly: it asks for a record to be queued or dropped and does
// not hold the queue itself.
//
// Moved out of app.js (issue #124). The wiring that used to run on import now
// runs in mountAddForm.

import { API_BASE, apiFetch, esc, formatTime } from "./common.js";
import { parseUserDateTime } from "./datetime.js";
import { renderMarkdown } from "./markdown.js";
import { attachImageUploads, embedImages, hydrateImages } from "./images.js";
import { clearRunFields, fieldsToRestore, loadLastRun, rememberLastRun } from "./lastrun.js";
import { formatAccuracy, formatCoordinates, requestPosition } from "./location.js";
import { composeWeather, describeReading, fetchWeather, weatherPoint } from "./weather.js";
import { OFFLINE, connectionState } from "./offline.js";
import { newEntry } from "./outbox.js";
import { setValue } from "./editing.js";
import { updateUtcPreview } from "./utcpreview.js";
import { refreshDatalists } from "./datalists.js";
import { customMetadataOf, mergeCustomRows } from "./custommetadata.js";
import { recordURL } from "./search.js";
import { refreshMissing, showMissing } from "./formcheck.js";
import { durabilityLevel, dropQueued, openOutbox, queueRecord, uploadPhotosOf } from "./outboxview.js";

// Who is filing, supplied at mount.
let subjectOf = () => null;

// --- Add Evidence ---

async function submitEvidence(andAnother) {
  const form = document.getElementById("add-form");
  const feedback = document.getElementById("add-feedback");

  // A missing field behind More details is opened up first, so the list's
  // link to it has somewhere to go.
  if ([...form.elements].some(el => el.willValidate && !el.validity.valid && el.closest(".add-detail"))) {
    setDetailsOpen(true);
  }
  if (showMissing(form, feedback)) {
    // Under the pinned Submit bar on a phone the message can be below the
    // fold; bring it up rather than leave a button that seems to do nothing.
    feedback.scrollIntoView({ block: "nearest", behavior: "smooth" });
    return;
  }

  let finishedAt;
  const rawFinished = form.finished_at.value.trim();
  if (rawFinished) {
    const d = parseUserDateTime(rawFinished);
    if (!d) {
      feedback.innerHTML = `<p class="feedback-error">Invalid date format. Use YYYY-MM-DD HH:MM (UTC)</p>`;
      return;
    }
    finishedAt = d.toISOString();
  } else {
    finishedAt = new Date().toISOString();
  }

  const metadata = {};
  const tags = form.tags.value.trim();
  if (tags) metadata.tags = tags.split(",").map(t => t.trim()).filter(Boolean);
  const notes = form.notes.value.trim();
  if (notes) metadata.notes = notes;
  // `observations` is the field DESIGN.md gives the manual evidence type for the
  // tester's own account of the run.
  const observations = form.observations.value.trim();
  if (/!\[attaching…\]\(#pending-\d+\)/.test(observations)) {
    feedback.innerHTML = '<p class="feedback-error">Wait for the attachments to finish uploading before submitting.</p>';
    return;
  }
  if (observations) metadata.observations = observations;
  const location = form.location.value.trim();
  if (location) {
    metadata.location = location;
    // The margin belongs to the fix, not to the field: it is filed only while
    // the text is still the one the device produced. Typing over it — even to
    // correct it — makes it a place the tester named, and a metre count from a
    // reading that is no longer shown would be a claim about someone else's.
    const accuracy = Number(form.location.dataset.accuracyM);
    if (form.location.dataset.fromDevice === location && Number.isFinite(accuracy)) {
      metadata.location_accuracy_m = accuracy;
    }
  }
  const weather = form.weather_conditions.value.trim();
  if (weather) {
    metadata.weather_conditions = weather;
    // Which hour the reading was for is filed only while the line is still the
    // service's, the same rule the location's accuracy follows: an edited line
    // is the tester's account of the weather, and an hour attached to it would
    // dress that up as a reading nobody can go back and check.
    if (form.weather_conditions.dataset.fromService === weather &&
        form.weather_conditions.dataset.observedAt) {
      metadata.weather_observed_at = form.weather_conditions.dataset.observedAt;
    }
  }
  Object.assign(metadata, readCustomFields());

  const record = {
    repo: form.repo.value.trim(),
    branch: form.branch.value.trim(),
    rcs_ref: form.rcs_ref.value.trim(),
    procedure_ref: form.procedure_ref.value.trim(),
    evidence_type: form.evidence_type.value.trim(),
    source: form.source.value.trim(),
    result: form.querySelector('[name="result"]:checked').value,
    finished_at: finishedAt,
  };
  if (Object.keys(metadata).length > 0) record.metadata = metadata;
  rememberLastRun(record);

  feedback.innerHTML = "";
  const btn = form.querySelector('button[type="submit"]');
  btn.setAttribute("aria-busy", "true");

  // The submission gets its identity here, at capture, whether or not it is
  // about to reach anything. If it is queued and sent days later, it goes with
  // the same token, so a retry files one record rather than two.
  //
  // Editing a queued record reuses its token: the corrected version is the
  // same submission, not a second one.
  const entry = newEntry(record, { id: editingEntryID || undefined, capturedBy: subjectOf() });

  try {
    if (connectionState() === OFFLINE) {
      // Do not spend a timeout finding out what the header already says.
      await queueEntry(entry, feedback, andAnother, form);
      return;
    }

    // The log's photos are on this device only (images.js keeps every one
    // there first), so they go before the record that names them. If they
    // cannot, the record waits in the outbox with them rather than being
    // filed pointing at images the store does not have.
    const photos = await uploadPhotosOf(entry.record);
    if (!photos.ok) {
      const why = { network: "the photos could not be uploaded", auth: "the session ended before the photos were uploaded",
        refused: "the store would not take the photos" }[photos.reason];
      await queueEntry(entry, feedback, andAnother, form, new Error(why));
      return;
    }

    const resp = await apiFetch(`${API_BASE}/evidence`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(entry.record),
    });
    const data = await resp.json();
    if (!resp.ok) {
      const msg = data.errors ? data.errors.map(e => e.message || e).join(", ") : (data.error || JSON.stringify(data));
      feedback.innerHTML = `<p class="feedback-error">${esc(msg)}</p>`;
      return;
    }
    // Filed, so it is not waiting any more. This matters when the record came
    // back out of the outbox to be corrected: the queued copy goes now.
    if (editingEntryID) {
      await dropQueued(editingEntryID);
      editingEntryID = null;
    }
    refreshDatalists();
    if (andAnother) {
      // A link rather than bare text, so the record just filed can be checked
      // in Search. It opens in a new tab: this one is mid-sitting.
      feedback.innerHTML = `<p class="feedback-ok">Created <a href="${esc(recordURL(data.id))}" target="_blank" rel="noopener"><code>${esc(data.id)}</code></a></p>`;
      resetFormForNext(form);
    } else {
      // Submit ends the sitting, and a weather line does not keep: it is a
      // reading for one hour, and the next record filled in on this form could
      // be days later. Leaving it in the box is how yesterday's sky ends up
      // filed as today's.
      clearWeather();
      feedback.innerHTML = `<p class="feedback-ok">Created <code>${data.id}</code> &mdash; switching to search...</p>`;
      setTimeout(() => {
        document.querySelector('[data-tab="search"]').click();
        feedback.innerHTML = "";
      }, 1000);
    }
  } catch (err) {
    // The post did not reach the store. That is not a reason to lose a record
    // somebody was standing in a field to write, so it goes in the queue and
    // the tester is told where it went. The token it already carries is what
    // makes sending it again safe, even if this attempt did in fact land.
    await queueEntry(entry, feedback, andAnother, form, err);
  } finally {
    btn.removeAttribute("aria-busy");
  }
}

// queueEntry puts a record in the outbox and says so plainly. A tester has to
// be able to tell "filed" from "waiting" at a glance — they are different
// states of the evidence, and only one of them is safe to walk away from.
async function queueEntry(entry, feedback, andAnother, form, err) {
  await queueRecord(entry);
  editingEntryID = null;

  const why = err ? `Could not reach the store (${esc(err.message)}).` : "Offline.";
  feedback.innerHTML =
    `<p class="feedback-ok">${why} Saved here and it will be sent when there is a connection ` +
    `&mdash; <a href="#" class="outbox-open">see what is waiting</a>.</p>` +
    // Said at the moment the tester first relies on the queue, not buried in a
    // dialog they may never open. A private window is the usual reason, and
    // finding out afterwards means finding out by losing a day of evidence.
    (durabilityLevel() === "session"
      ? `<p class="feedback-error">This browser is not storing anything on disk &mdash; ` +
        `these records will be gone when you close this tab. Send them before you do.</p>`
      : "");
  feedback.querySelector(".outbox-open").addEventListener("click", event => {
    event.preventDefault();
    openOutbox();
  });

  if (andAnother) resetFormForNext(form);
}

// resetFormForNext clears what belongs to the run just filed and keeps what
// belongs to the sitting.
//
// Location, weather, tags and custom metadata are deliberately kept: a tester
// filing several runs in a row is still standing where they were, under the
// same sky, describing the same setup, and typing all of it again for each one
// is how the fields stop being filled. The reading is an hour wide, which is
// longer than a burst of manual records takes.
function resetFormForNext(form) {
  clearRunFields(form);
  updateTestLogPreview();
  // The next run finished after the last one, so the finish time moves on to
  // now, unless somebody typed it.
  if (!finishedTyped) {
    form.finished_at.value = formatTime(new Date().toISOString());
    updateUtcPreview(form.finished_at);
  }
  for (const value of document.querySelectorAll("#custom-fields-list .cf-prefilled")) value.classList.remove("cf-prefilled");
}

function customRows() {
  return [...document.querySelectorAll(".custom-field-row")].map(row => ({
    key: row.querySelector(".cf-key").value,
    value: row.querySelector(".cf-value").value,
    prefilled: row.querySelector(".cf-value").classList.contains("cf-prefilled"),
  }));
}

function addCustomFieldRow({ key = "", value = "", prefilled = false } = {}) {
  const list = document.getElementById("custom-fields-list");
  const row = document.createElement("div");
  row.className = "custom-field-row grid";
  row.innerHTML = `
    <input type="text" placeholder="key" class="cf-key" value="${esc(key)}">
    <input type="text" placeholder="value" class="cf-value" value="${esc(value)}">
    <button type="button" class="secondary outline cf-remove">&times;</button>
  `;
  const valueInput = row.querySelector(".cf-value");
  if (prefilled) {
    valueInput.classList.add("cf-prefilled");
    valueInput.title = "Taken from the last record of this procedure; check it still applies";
  }
  valueInput.addEventListener("input", () => valueInput.classList.remove("cf-prefilled"));
  row.querySelector(".cf-remove").addEventListener("click", () => row.remove());
  list.appendChild(row);
  return row;
}

// suggestCustomMetadata offers the custom keys and values of the last record
// filed for this procedure, or else of the last one this tester filed to the
// repository, so the first record of a sitting starts with the usual rows.
async function suggestCustomMetadata(form) {
  const procedure = form.procedure_ref.value.trim();
  if (!procedure) return;
  const latest = async (params) => {
    const query = new URLSearchParams({ ...params, sort: "finished_at", order: "desc", limit: "5" });
    const resp = await apiFetch(`${API_BASE}/evidence?${query}`);
    if (!resp.ok) return null;
    const { records = [] } = await resp.json();
    return records.find(r => !r.metadata?.campaign) || null;
  };
  try {
    let record = await latest({ procedure_ref: procedure });
    const repo = form.repo.value.trim(), source = form.source.value.trim();
    if (!record && repo && source) record = await latest({ repo, source });
    if (!record || form.procedure_ref.value.trim() !== procedure) return;
    const merged = mergeCustomRows(customRows(), customMetadataOf(record.metadata));
    document.getElementById("custom-fields-list").replaceChildren();
    merged.forEach(addCustomFieldRow);
  } catch { /* suggestions are a convenience; offline they simply do not appear */ }
}

// Procedure suggestions follow what is typed, so a store with many procedures
// does not ship all of them to every form.
let procedureLookup;
function suggestProcedures(input) {
  clearTimeout(procedureLookup);
  const typed = input.value.trim();
  if (typed.length < 2) return;
  procedureLookup = setTimeout(async () => {
    try {
      const query = new URLSearchParams({ field: "procedure_ref", q: typed, limit: "50" });
      const resp = await apiFetch(`${API_BASE}/evidence/distinct?${query}`);
      if (!resp.ok) return;
      const { values = [] } = await resp.json();
      document.getElementById("procedures-list").innerHTML = values.map(v => `<option value="${esc(v)}"></option>`).join("");
    } catch { /* no suggestions offline */ }
  }, 200);
}

// Whether the finish time was typed rather than filled in by the form.
let finishedTyped = false;
// The queued record currently loaded back into the form, if any. Its token is
// reused on submit, so correcting a record replaces it rather than filing a
// second copy of the same run.
let editingEntryID = null;

function readCustomFields() {
  const fields = {};
  document.querySelectorAll(".custom-field-row").forEach(row => {
    const key = row.querySelector(".cf-key").value.trim();
    const val = row.querySelector(".cf-value").value.trim();
    if (key) fields[key] = val;
  });
  return fields;
}

// --- Test log preview ---

// Markdown is only worth offering if the tester can see what it will look like
// before the record is filed; afterwards the log is immutable.
function updateTestLogPreview() {
  const preview = document.getElementById("test-log-preview");
  if (preview.hidden) return;
  const raw = document.querySelector('#add-form [name="observations"]').value;
  preview.innerHTML = raw.trim()
    ? renderMarkdown(raw)
    : `<p class="test-log-empty">Nothing written yet.</p>`;
  hydrateImages(preview);
}

// Pasting a screenshot is how a tester attaches one — the alternative is
// finding a file, naming it, and uploading it somewhere else first, which is
// how photos end up not being attached at all.
attachImageUploads(
  document.querySelector('#add-form [name="observations"]'),
  msg => {
    document.getElementById("add-feedback").innerHTML =
      `<p class="feedback-error">${esc(msg)}</p>`;
  },
);

// --- Writing the weather down ---

// The lookup needs a server; the sky does not. Offline the button says so and
// the tester writes what they can see, which on a proving ground is better
// information anyway: they are standing in it.
const composeFields = {
  description: "wc-description",
  temperatureC: "wc-temperature",
  windKph: "wc-wind",
  humidity: "wc-humidity",
  precipitationMm: "wc-precipitation",
};

function readComposeFields() {
  const values = {};
  for (const [key, elementID] of Object.entries(composeFields)) {
    values[key] = document.getElementById(elementID).value;
  }
  return values;
}

function updateComposePreview() {
  const line = composeWeather(readComposeFields());
  document.getElementById("wc-preview").textContent = line
    ? `Will be filed as: ${line}`
    : "Fill in whatever you can see. Anything you leave empty is left out.";

  // Live, into the field itself. There is no Apply button because there is
  // nothing to apply: the boxes are a way of typing the line, and the line is
  // what is filed.
  const input = document.querySelector('#add-form [name="weather_conditions"]');
  // A plain assignment, unlike the buttons above, and deliberately. This runs on
  // every keystroke in the composer boxes, and an undoable write has to focus
  // the field it writes to — which would pull the caret out of the box being
  // typed in and back again, dozens of times, breaking IME along the way. The
  // composer's own boxes keep their undo; the line they compose is not
  // somewhere anybody is typing.
  input.value = line;
  // A written line is the tester's own account and never a reading, so the hour
  // an actual reading would have carried stays off it. That difference is what
  // lets a reader tell the two apart months later.
  delete input.dataset.fromService;
  delete input.dataset.observedAt;
}

for (const elementID of Object.values(composeFields)) {
  document.getElementById(elementID).addEventListener("input", updateComposePreview);
}

// clearWeather empties the field and everything that was true about it.
function clearWeather() {
  const input = document.querySelector('#add-form [name="weather_conditions"]');
  input.value = "";
  delete input.dataset.fromService;
  delete input.dataset.observedAt;
  const status = document.getElementById("weather-status");
  status.textContent = "";
  status.classList.remove("location-status-error");

  const panel = document.getElementById("weather-compose");
  panel.hidden = true;
  for (const elementID of Object.values(composeFields)) {
    document.getElementById(elementID).value = "";
  }
}

// beginCorrection loads a queued record back into the form.
//
// The whole of it lives here rather than at the call site, because every part
// is this module's business: which record is being corrected, what the fields
// then say, and that submitting will replace it rather than file a second copy.
// The outbox only has to name the record.
export function beginCorrection(entry) {
  editingEntryID = entry.id;
  fillFormFromRecord(entry.record);
  // Everything the record holds is shown, not left behind More details.
  setDetailsOpen(true);
  document.querySelector('[data-tab="add"]').click();
  document.getElementById("add-feedback").innerHTML =
    `<p class="feedback-ok">Correcting a record that is waiting to send. ` +
    `Submitting replaces it rather than filing a second copy.</p>`;
}

// setDetailsOpen shows or hides the fields behind More details. Only a phone
// hides them (app.css); on a desktop the class changes nothing.
function setDetailsOpen(open) {
  const form = document.getElementById("add-form");
  const toggle = document.getElementById("add-details-toggle");
  form.classList.toggle("details-open", open);
  if (!toggle) return;
  toggle.setAttribute("aria-expanded", String(open));
  toggle.textContent = open ? "Fewer details" : "More details";
}

function fillFormFromRecord(record) {
  const form = document.getElementById("add-form");
  const metadata = record.metadata || {};

  for (const field of ["repo", "branch", "rcs_ref", "procedure_ref", "evidence_type", "source"]) {
    if (form[field]) form[field].value = record[field] || "";
  }
  const result = form.querySelector(`[name="result"][value="${record.result}"]`);
  if (result) result.checked = true;
  if (record.finished_at) {
    form.finished_at.value = formatTime(record.finished_at);
  }
  form.tags.value = (metadata.tags || []).join(", ");
  form.notes.value = metadata.notes || "";
  form.observations.value = metadata.observations || "";
  form.location.value = metadata.location || "";
  form.weather_conditions.value = metadata.weather_conditions || "";
  updateTestLogPreview();
}

export function pinSourceToCaller(me) {
  const input = document.querySelector('#add-form [name="source"]');
  if (!input || !me.authenticated) return;
  if ((me.permissions || []).includes("source:any")) return;

  input.value = me.subject;
  input.readOnly = true;
  input.title = `Filed as ${me.subject}, the account you are signed in as`;

  const label = input.closest("label");
  const hint = label?.querySelector("small");
  if (hint) hint.textContent = "(you)";
}

// mountAddForm wires the tab. `subject` is how the form learns who is filing,
// passed in rather than read from here so that one place owns the answer.
export function mountAddForm({ subject = () => null } = {}) {
  subjectOf = subject;

  // The form opens on the current time, which is what a tester filing a run
  // they have just finished would otherwise type.
  document.querySelector('#add-form [name="finished_at"]').value =
    formatTime(new Date().toISOString());

  // The next record at a rig is nearly always about the same repository,
  // branch, build and procedure as the last one filed on this device (#162).
  const form = document.getElementById("add-form");
  for (const [name, value] of Object.entries(fieldsToRestore(loadLastRun(), {
    repo: form.repo.value, branch: form.branch.value, rcs_ref: form.rcs_ref.value, procedure_ref: form.procedure_ref.value,
  }))) {
    form[name].value = value;
  }

  document.getElementById("add-details-toggle").addEventListener("click", () => {
    setDetailsOpen(!form.classList.contains("details-open"));
  });

  // A photo from the camera or the library, into the log where the caret was.
  const photoInput = document.getElementById("add-photo-input");
  document.getElementById("add-photo").addEventListener("click", () => photoInput.click());
  photoInput.addEventListener("change", () => {
    embedImages(form.observations, photoInput.files, msg => {
      document.getElementById("add-feedback").innerHTML = `<p class="feedback-error">${esc(msg)}</p>`;
    });
    // Cleared, so choosing the same picture again still counts as a change.
    photoInput.value = "";
  });

  // --- Custom metadata fields ---

  document.getElementById("add-custom-field").addEventListener("click", () => {
    addCustomFieldRow().querySelector(".cf-key").focus();
  });
  form.finished_at.addEventListener("input", () => { finishedTyped = true; });
  form.procedure_ref.addEventListener("input", () => suggestProcedures(form.procedure_ref));
  form.procedure_ref.addEventListener("change", () => suggestCustomMetadata(form));

  document.getElementById("test-log-preview-toggle").addEventListener("click", (e) => {
    const preview = document.getElementById("test-log-preview");
    preview.hidden = !preview.hidden;
    e.target.setAttribute("aria-expanded", String(!preview.hidden));
    e.target.textContent = preview.hidden ? "Preview" : "Hide preview";
    updateTestLogPreview();
  });

  document.querySelector('#add-form [name="observations"]')
    .addEventListener("input", updateTestLogPreview);

  document.getElementById("fill-now").addEventListener("click", () => {
    const input = document.querySelector('#add-form [name="finished_at"]');
    // Undoably: a button that fills a field in is one a tester may want to take
    // back, and taking it back is what Cmd-Z is for (issue #83).
    setValue(input, formatTime(new Date().toISOString()));
    updateUtcPreview(input);
    finishedTyped = false;
  });

  // --- Location ---

  // The button fills the field rather than replacing it: what it writes is text
  // the tester can correct, add a bay number to, or throw away. The field works
  // with the button never pressed, which is also what happens on a desktop with
  // no receiver in it.
  document.getElementById("fill-location").addEventListener("click", async (e) => {
    const input = document.querySelector('#add-form [name="location"]');
    const status = document.getElementById("location-status");
    const btn = e.currentTarget;

    status.classList.remove("location-status-error");
    status.textContent = "Locating…";
    btn.setAttribute("aria-busy", "true");
    btn.disabled = true;

    try {
      const { lat, lon, accuracy } = await requestPosition();
      setValue(input, formatCoordinates(lat, lon));
      input.dataset.fromDevice = input.value;
      input.dataset.accuracyM = accuracy;
      status.textContent = formatAccuracy(accuracy)
        ? `This device's position, ${formatAccuracy(accuracy)}`
        : "This device's position";
    } catch (err) {
      status.textContent = err.message;
      status.classList.add("location-status-error");
    } finally {
      btn.removeAttribute("aria-busy");
      btn.disabled = false;
    }
  });

  // An edited field is the tester's own account of the place again, so the
  // device's margin stops applying to it and the note about where it came from
  // stops being true.
  document.querySelector('#add-form [name="location"]').addEventListener("input", (e) => {
    if (e.target.dataset.fromDevice === e.target.value) return;
    delete e.target.dataset.fromDevice;
    delete e.target.dataset.accuracyM;
    const status = document.getElementById("location-status");
    status.textContent = "";
    status.classList.remove("location-status-error");
  });

  // --- Weather ---

  // The lookup is asked for the place and hour the record already names, so it
  // wants a location and a finish time filled in first — but neither is required,
  // and neither is worth refusing over: an empty location falls back to the
  // device, and an empty finish time means the run is happening now, which is
  // what the record itself would say.
  document.getElementById("fill-weather").addEventListener("click", async (e) => {
    const input = document.querySelector('#add-form [name="weather_conditions"]');
    const status = document.getElementById("weather-status");
    const btn = e.currentTarget;

    status.classList.remove("location-status-error");

    if (connectionState() === OFFLINE) {
      // The lookup is a server call by design (DESIGN.md §4.5), so there is
      // nothing to wait for. Saying so beats a spinner that ends in a timeout.
      status.textContent = "No connection, so there is nobody to ask. Write down what you can see instead.";
      status.classList.add("location-status-error");
      document.getElementById("weather-compose").hidden = false;
      updateComposePreview();
      document.getElementById("wc-description").focus();
      return;
    }

    status.textContent = "Looking up the weather…";
    btn.setAttribute("aria-busy", "true");
    btn.disabled = true;

    try {
      const location = document.querySelector('#add-form [name="location"]').value.trim();
      const point = await weatherPoint(location, requestPosition);

      // The record's own finish time, not now: a tester filing yesterday
      // evening's run wants yesterday evening's weather, and today's would be a
      // plausible-looking untruth. An unparseable box is left to the field's own
      // preview to complain about; the lookup just asks about now.
      const rawFinished = document.querySelector('#add-form [name="finished_at"]').value.trim();
      const when = rawFinished ? parseUserDateTime(rawFinished) : null;

      const reading = await fetchWeather(point, when);
      setValue(input, reading.summary);
      input.dataset.fromService = reading.summary;
      if (reading.observed_at) input.dataset.observedAt = reading.observed_at;
      status.textContent = describeReading(reading, point.source);
    } catch (err) {
      status.textContent = err.message;
      status.classList.add("location-status-error");
    } finally {
      btn.removeAttribute("aria-busy");
      btn.disabled = false;
    }
  });

  document.getElementById("compose-weather").addEventListener("click", () => {
    const panel = document.getElementById("weather-compose");
    panel.hidden = !panel.hidden;
    if (panel.hidden) return;

    const status = document.getElementById("weather-status");
    status.classList.remove("location-status-error");
    status.textContent = "";
    updateComposePreview();
    document.getElementById("wc-description").focus();
  });

  // Editing the line makes it the tester's account of the weather again — which
  // is the point of leaving it editable, since the person who was standing there
  // outranks a model that put the hailstorm two valleys away. The hour the
  // service read stops applying to it at the same moment.
  document.querySelector('#add-form [name="weather_conditions"]').addEventListener("input", (e) => {
    if (e.target.dataset.fromService === e.target.value) return;
    delete e.target.dataset.fromService;
    delete e.target.dataset.observedAt;
    const status = document.getElementById("weather-status");
    status.textContent = "";
    status.classList.remove("location-status-error");
  });

  // Once Submit has named what is missing, the list shrinks as each field is
  // filled in, and goes when nothing is.
  for (const type of ["input", "change"]) {
    document.getElementById("add-form").addEventListener(type, () => {
      refreshMissing(document.getElementById("add-form"), document.getElementById("add-feedback"));
    });
  }

  document.getElementById("add-form").addEventListener("submit", (e) => {
    e.preventDefault();
    submitEvidence(false);
  });

  document.getElementById("add-another").addEventListener("click", () => {
    submitEvidence(true);
  });
}
