// Custom metadata that carries over from one record to the next.
//
// A tester filing a burst of runs keeps describing the same setup: the same
// vehicles, the same rig, the same operator. Retyping those keys and values
// for every record is where the clicks go and where typos come from. So the
// custom rows survive "Submit & Add Another", and naming a procedure offers the
// custom keys of the last record filed for it. Nothing here overwrites a value
// somebody typed; it only fills what is empty.

// Metadata the form writes from its own fields; never offered as custom rows.
const OWN_FIELDS = new Set([
  "tags", "notes", "observations", "location", "location_accuracy_m",
  "weather_conditions", "weather_observed_at", "campaign", "procedure_modified",
]);

// customMetadataOf returns the custom key/value pairs of a record's metadata:
// plain values the form does not fill itself.
export function customMetadataOf(metadata) {
  const out = [];
  for (const [key, value] of Object.entries(metadata || {})) {
    if (OWN_FIELDS.has(key) || !key.trim()) continue;
    if (!["string", "number", "boolean"].includes(typeof value)) continue;
    out.push({ key, value: String(value) });
  }
  return out;
}

// mergeCustomRows adds the suggested pairs to the rows in the form: an unknown
// key becomes a new row, a known key with an empty value gets the suggested
// value. Typed values and rows nobody suggested stay as they are. Suggested
// values are flagged so the form can mark them for confirmation.
export function mergeCustomRows(rows, suggested) {
  const out = rows.map(row => ({ ...row }));
  for (const { key, value } of suggested) {
    const row = out.find(r => r.key.trim() === key);
    if (!row) out.push({ key, value, prefilled: Boolean(value) });
    else if (!row.value.trim() && value) Object.assign(row, { value, prefilled: true });
  }
  return out;
}
