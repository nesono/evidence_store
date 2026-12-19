// What the page is made of, kept so that it opens with no server to ask.
//
// This caches the application and nothing else. No evidence, no search result,
// no analytics window is ever stored here: a record answered from a cache is a
// claim about the archive that may have been true last Tuesday, and a tester
// cannot tell it from a live one. Offline, a question about the archive gets an
// error, which is the truthful answer. What offline support means in this store
// is that the page loads and a record can be *written* (docs/offline-support-plan.md),
// not that the archive is available in the field.
//
// A classic worker rather than a module one. This is the layer whose whole job
// is to work when things are degraded, so it is written to the oldest service
// worker API rather than the newest, and the shell list lives inline instead of
// being imported. web/tests/offline_shell_test.mjs reads the list back out of
// this file to check it against what the page actually loads.

// Bumped with the stylesheet version in index.html, so activation deletes the
// previous cache rather than keeping an old stylesheet around indefinitely.
// v3: style.css folded into app.css. v4: the phone shell (#162). v5: naming
// what a form is missing. v6: Add Result on a phone. v7: Search on a phone. v8: tablets (#163). v9: a nav that does not move. v10: a record for a reader (#190).
// v11: wider record, revision copy, map and expandable technical details.
// v12: standalone record tabs, page scrolling and a copyable header version.
// v13: streaming video and image playback with scoped media URLs.
// v14: multi-column search sorting and responsive controls.
// v15: fixed sort-indicator space and single-line table headers.
// v16: campaign package browser and definition previews.
// v17: distinct campaign overview and procedure detail regions.
// v18: incrementally filtered, paginated procedure list.
// v19: compact procedure rows, wrapping only when space requires it.
// v20: left-align the contents of procedure list buttons.
// v21: compact procedure table matching the Search view.
// v22: cell-owned procedure spacing and aligned text baselines.
// v23: online campaign attempt drafts.
// v24: floating circular close control on attempt drafts.
// v25: immutable campaign finalization and evidence summaries.
// v26: finish-time shortcuts and synchronized UTC picker.
// v27: full manual-result context for campaign capture.
// v28: suppress inherited list-item bullets in campaign listings.
// v29: actionable finalization validation beside the action.
// v30: required-field guidance and close-on-finalization.
// v31: distinguish check outcomes from the overall procedure verdict.
// v32: one finish-time field with Now / Created / Pick date actions.
// v33: field-level required markers and invalid borders.
// v34: fetch scripts network-first so updated HTML never uses stale cached DOM code.
// v36: Search detail pane and understated Raw display disclosure.
// v37: use the verdict and procedure as the record detail heading.
// v38: shared campaign execution workspace.
// v39: spaced, link-style campaign package back navigation.
// v40: prepared offline campaigns and durable attempt synchronization.
// v41: product-built packages and explicit execution start after import.
// v42: single-line package listings with repository and copy-commit links.
// v43: full-width package list with selection-driven detail pane.
// v44: aligned package tables with column headers in both package views.
// v45: procedure counts in package tables.
// v46: one campaign workspace toolbar with explicit Back navigation.
// v47: separate attempt defaults behind a concise Details disclosure.
// v48: location/weather first, deliberate attempt overrides in Details.
// v49: compact attempt actions and two-line procedure status icons.
// v50: right-aligned attempt actions with Finalize as the primary action.
// v51: subdued Details disclosure above location and weather.
// v52: campaign execution table with progress counts and lifecycle circles.
// v53: align campaign filter controls and Refresh.
// v54: bordered attempt Details disclosure.
// v55: matching shaded disclosure boxes with chevrons.
// v56: recover failed offline creations and preserve online campaign history.
// v60: one-row check outcomes, an overall result that follows from the checks, folded instruction details,
//      check progress per procedure, software changes during a campaign.
// v62: optional repeat of a procedure with the campaign's new software.
// v63: align the campaign software header and use the package's original context.
// v64: carry updated campaign software into resumed unassessed drafts.
// v65: show campaign defaults without starting a draft until the first change.
// v66: suppress software-change prompts on finalized attempts.
// v67: move the finish time on after Submit & Add Another.
// v68: suggest procedures and their custom keys on Add Result.
// v69: show campaign instructions at full height.
const VERSION = "v69";
const SHELL_CACHE = `evidence-shell-${VERSION}`;

// Everything the page needs before it can render anything at all. Adding a
// module to index.html and forgetting to add it here would produce a page that
// works in the office and is blank on a proving ground, which is the failure
// this file exists to prevent — so a test fails instead.
const SHELL = [
  "/",
  "/index.html",
  // Queried to match index.html, which says why.
  "/app.css?v=69",
  "/app.js",
  "/blobref.js",
  "/access.js",
  "/addform.js",
  "/analytics.js",
  "/common.js",
  "/campaigns.js",
  "/campaignworkspace.js",
  "/campaignoffline.js",
  "/campaigndrafts.js",
  "/campaignresult.js",
  "/finishtime.js",
  "/finalizationcheck.js",
  "/draftmanual.js",
  "/campaignview.js",
  "/custommetadata.js",
  "/datalists.js",
  "/datepicker.js",
  "/datetime.js",
  "/evidencetype.js",
  "/formcheck.js",
  "/editing.js",
  "/images.js",
  "/lastrun.js",
  "/location.js",
  "/markdown.js",
  "/markdownedit.js",
  "/offline.js",
  "/outbox.js",
  "/outboxview.js",
  "/phonenav.js",
  "/search.js",
  "/tagfit.js",
  "/sync.js",
  "/utcpreview.js",
  "/weather.js",
  "/manifest.webmanifest",
  "/icon.svg",
  "/icon-192.png",
  "/icon-512.png",
  "/apple-touch-icon.png",
];

// Paths that must always reach the server, whatever happens. The API is the
// obvious one; the login flows matter just as much, because a cached redirect
// is a login that can never complete.
// /version is here for a different reason from the rest: it would cache
// perfectly well, and a cached one is exactly the problem. The version is what
// somebody reads out when they are already confused, and a remembered answer
// would name a build that may have been replaced since.
const NEVER_CACHED = ["/api/", "/auth/", "/healthz", "/version", "/media/"];

self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      .then(cache => cache.addAll(SHELL))
      // Take over straight away. The alternative — waiting for every tab to
      // close — means a tester who reloads before leaving still carries the
      // previous version into the field.
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(names => Promise.all(
        names.filter(name => name.startsWith("evidence-shell-") && name !== SHELL_CACHE)
          .map(name => caches.delete(name)),
      ))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", event => {
  const request = event.request;

  // A GET is the only thing that can be answered from a cache. A POST that
  // cannot reach the server has to fail here so the page can queue it, which
  // is what phase 3 of the plan does with the answer.
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (NEVER_CACHED.some(prefix => url.pathname.startsWith(prefix))) return;

  // A navigation gets the network first, so a deploy reaches an online tester
  // on their next load rather than whenever the worker happens to update. With
  // no network it gets the shell, which is the whole point.
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).catch(() => caches.match("/index.html", { cacheName: SHELL_CACHE })),
    );
    return;
  }

  // HTML is network-first. Its DOM and the scripts that operate on it must
  // update together: stale-while-revalidate could serve an old script that
  // addresses elements removed by the new page. Bypass the HTTP cache as well;
  // use the shell copy only when the network is actually unavailable.
  if (url.pathname.endsWith(".js")) {
    event.respondWith(networkFirstScript(request));
    return;
  }

  event.respondWith(staleWhileRevalidate(request));
});

async function networkFirstScript(request) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const response = await fetch(request, { cache: "no-store" });
    if (response.ok && response.type === "basic") {
      await cache.put(request, response.clone());
    }
    return response;
  } catch {
    return await cache.match(request) || new Response("offline and not in the cache", {
      status: 503, headers: { "Content-Type": "text/plain" },
    });
  }
}

// Answer from the cache at once, and replace it with whatever the network says
// for next time.
//
// Cache-first would strand a tester on an old app until the worker itself
// changed; network-first would make every asset wait out a timeout on a link
// that is technically connected and effectively not, which is the normal state
// of a phone at a proving ground.
async function staleWhileRevalidate(request) {
  const cache = await caches.open(SHELL_CACHE);
  const cached = await cache.match(request);

  const network = fetch(request)
    .then(response => {
      // Only a real, complete answer is worth keeping. An opaque response has
      // no status to read, and caching a 404 would make one deploy's mistake
      // permanent.
      if (response.ok && response.type === "basic") {
        cache.put(request, response.clone());
      }
      return response;
    })
    .catch(() => undefined);

  if (cached) return cached;

  const response = await network;
  if (response) return response;

  // Nothing cached and nothing reachable: say so in a way a fetch caller can
  // read, rather than throwing something that surfaces as "Failed to fetch".
  return new Response("offline and not in the cache", {
    status: 503,
    statusText: "Offline",
    headers: { "Content-Type": "text/plain" },
  });
}
