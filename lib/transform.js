'use strict';

// Transforms a PsychoJS-generated experiment JS file to add:
//   1. Checkpoint restore  — before each `for (const thisTrial of X)` loop
//   2. Checkpoint save     — at the start of each `*LoopEndIteration` body
//   3. Escape-key quit     — exit cleanly without saving/downloading data
//   4. Data upload         — redirect PsychoJS's local download to our server
//      (this last one is handled by checkpoint.js at runtime, not here)
//
// PsychoPy Builder produces highly predictable JS, so targeted regex is reliable.

function transformExperimentJs(src) {
  let out = src;

  // ── 0. Inject missing resources into psychoJS.start() ─────────────────────
  // In LOCAL mode PsychoJS won't pre-fetch anything unless a resources list is
  // provided. Scan the file for all local asset references (images, xlsx, csv,
  // audio) and inject them so getResource() can find them at runtime.
  {
    const assetRe = /['"`]([^'"`]+\.(png|jpg|jpeg|gif|svg|wav|mp3|ogg|xlsx|csv))[`'"`]/gi;
    const seen = new Set();
    const resources = [];
    let m;
    while ((m = assetRe.exec(src)) !== null) {
      const p = m[1];
      if (!p.startsWith('http') && !seen.has(p)) {
        seen.add(p);
        resources.push(`  { name: ${JSON.stringify(p)}, path: ${JSON.stringify(p)} }`);
      }
    }
    if (resources.length > 0) {
      const resourcesBlock = `[\n${resources.join(',\n')}\n]`;
      // Inject into psychoJS.start() — handles both `resources: [...]` already
      // present and the bare `psychoJS.start({ expName, expInfo })` form.
      out = out.replace(
        /psychoJS\.start\(\{([^}]*?)\}\)/s,
        (match, inner) => {
          if (/resources\s*:/.test(inner)) return match; // already has resources
          return `psychoJS.start({${inner.replace(/,?\s*$/, '')},\n  resources: ${resourcesBlock}\n})`;
        }
      );
    }
  }

  // ── 1. Pre-fill expInfo participant fields before DlgFromDict is called ──────
  // DlgFromDict reads from the dictionary object when the dialog renders (not
  // at schedule time), so setting expInfo[key] before psychoJS.start() is
  // enough — the value will appear pre-filled in the input when it renders.
  // checkpoint.js then hides the dialog and auto-clicks OK.
  out = out.replace(
    /psychoJS\.schedule\(psychoJS\.gui\.DlgFromDict\(/,
    `if (window._pp) {
  Object.keys(expInfo).forEach(function(_ppKey) {
    if (/participant|worker|subject|prolific/i.test(_ppKey)) {
      expInfo[_ppKey] = window._pp.participantId;
    }
  });
}
psychoJS.schedule(psychoJS.gui.DlgFromDict(`
  );

  // ── 2. Restore handler before the for-of loop ──────────────────────────────
  // Pattern (always generated this way):
  //   psychoJS.experiment.addLoop(X);
  //   currentLoop = X;
  //
  //   for (const thisX of X) {
  //
  // We inject `await window._pp.patchHandler(X);` before the for loop.
  out = out.replace(
    /(psychoJS\.experiment\.addLoop\((\w+)\);[\s\S]*?)(for \(const \w+ of \2\))/g,
    (match, before, handlerVar, forLine) =>
      `${before}if (window._pp) window._pp.patchHandler(${handlerVar});\n    ${forLine}`
  );

  // ── 2. Save checkpoint at the top of each loop-end-iteration body ─────────
  // Newer PsychoJS (2022+): per-loop named functions — `*LoopEndIteration`
  // `snapshot` is in scope via closure — pass it so saveCheckpoint uses its thisN
  // rather than handler.thisN (which is already at nTotal after the scheduling loop).
  out = out.replace(
    /(function \w+LoopEndIteration\([^)]*\)\s*\{[\s\S]*?return async function\s*\(\)\s*\{)/g,
    '$1\n    if (window._pp) window._pp.saveCheckpoint(currentLoop, snapshot, typeof psychoJS !== "undefined" ? psychoJS : null);'
  );
  // Older PsychoJS (2021.x): single shared `endLoopIteration` function
  out = out.replace(
    /(function endLoopIteration\([^)]*\)\s*\{[\s\S]*?return function\s*\(\)\s*\{)/g,
    '$1\n    if (window._pp) window._pp.saveCheckpoint(currentLoop, snapshot, typeof psychoJS !== "undefined" ? psychoJS : null);'
  );

  // ── 3a. Clear skip flag after the last loop ends ──────────────────────────
  // When all pending loops have been processed and a LoopEnd fires, there are
  // no more loops to fast-forward — post-experiment screens must run normally.
  // Pattern: `function *LoopEnd() {`  (synchronous, no inner return function)
  out = out.replace(
    /(function \w+LoopEnd\([^)]*\)\s*\{)/g,
    '$1\n  if (window._pp && window._pp._pendingLoops !== undefined && window._pp._pendingLoops.size === 0) window._pp._resumeSkip = false;'
  );

  // ── 3b. Skip intro routines on resume ─────────────────────────────────────
  // checkpoint.js sets _pp._resumeSkip=true when there is saved progress.
  // Returning Scheduler.Event.NEXT from *RoutineEachFrame immediately ends
  // that routine so the scheduler moves on. patchHandler clears the flag
  // once we've reached the correct loop starting position.
  out = out.replace(
    /(function \w+RoutineEachFrame\([^)]*\)\s*\{\s*return (?:async )?function\s*\(\)\s*\{)/g,
    '$1\n    if (window._pp && window._pp._resumeSkip) return Scheduler.Event.NEXT;'
  );

  // ── 4. Quit handling ────────────────────────────────────────────────────────
  // Newer PsychoJS: `async function quitPsychoJS`
  // Older PsychoJS: `function quitPsychoJS` (synchronous)
  //
  // isCompleted=false  → escape/abort — close window silently, no data save.
  // isCompleted=true   → normal finish — signal server to delete checkpoint
  //                      and redirect to /done for a thank-you screen.
  out = out.replace(
    /(async function|function) quitPsychoJS\(message, isCompleted\) \{/,
    `$1 quitPsychoJS(message, isCompleted) {
  if (!isCompleted) {
    psychoJS.window.close();
    return Scheduler.Event.QUIT;
  }
  if (window._pp) {
    var _ppDone = function() {
      fetch('/api/complete', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, keepalive: true,
        body: JSON.stringify({ studyId: window._pp.studyId }),
      }).catch(function(){});
      window.location.href = '/done?study=' + encodeURIComponent(window._pp.studyId);
    };
    var _ppExp = psychoJS.experiment;
    var _ppTd  = _ppExp && _ppExp._trialsData;
    if (_ppTd && _ppTd.length > 0) {
      var _ppKeys = Array.from(new Set(_ppTd.flatMap(function(r){ return Object.keys(r); })));
      var _ppEsc  = function(v){ var s=v==null?'':String(v); return (s.indexOf(',')>=0||s.indexOf('"')>=0||s.indexOf('\\n')>=0)?'"'+s.replace(/"/g,'""')+'"':s; };
      var _ppCsv  = [_ppKeys.join(',')].concat(_ppTd.map(function(r){ return _ppKeys.map(function(k){ return _ppEsc(k in r?r[k]:''); }).join(','); })).join('\\n');
      var _ppFn   = ((_ppExp._experimentName)||'experiment') + '_' + window._pp.participantId + '.csv';
      fetch('/api/data', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, keepalive: true,
        body: JSON.stringify({ studyId: window._pp.studyId, filename: _ppFn, data: _ppCsv }),
      }).then(_ppDone).catch(_ppDone);
    } else {
      _ppDone();
    }
    return Scheduler.Event.QUIT;
  }`
  );

  return out;
}

module.exports = { transformExperimentJs };
