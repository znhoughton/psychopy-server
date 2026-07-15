(function () {
  if (!window._pp) return;

  var studyId      = window._pp.studyId;
  var participantId = window._pp.participantId;
  var checkpoint   = window._pp.checkpoint;

  console.log('[_pp] participantId:', participantId);
  console.log('[_pp] checkpoint on load:', checkpoint);

  window._pp.checkpointState = checkpoint || {};

  // _pendingLoops tracks loops with saved data that haven't been processed yet.
  // LoopEnd functions check this: when it's empty all loops are accounted for,
  // so post-experiment screens (survey code) must not be skipped.
  window._pp._pendingLoops = new Set(
    Object.keys(window._pp.checkpointState).filter(function (k) {
      return window._pp.checkpointState[k] && window._pp.checkpointState[k].completedCount > 0;
    })
  );

  window._pp._resumeSkip = window._pp._pendingLoops.size > 0;
  if (window._pp._resumeSkip) console.log('[_pp] resuming — will skip intro routines');

  // ── Restore a TrialHandler to the saved position ─────────────────────────
  window._pp.patchHandler = function (handler) {
    // Always mark this loop as processed so LoopEnd knows pending count.
    window._pp._pendingLoops.delete(handler.name);

    var saved = window._pp.checkpointState[handler.name];
    if (!saved || !saved.completedCount) {
      // No saved progress — start this loop from the beginning, stop skipping.
      window._pp._resumeSkip = false;
      return;
    }

    var nTotal    = handler.nTotal || (handler.nReps * handler.nStim) || 0;
    var advanceBy = Math.min(saved.completedCount, nTotal);

    console.log('[_pp] restoring', handler.name,
      '— completedCount:', saved.completedCount, '/ nTotal:', nTotal,
      '— advancing by:', advanceBy);

    handler._trialSequence = saved.trialSequence;
    handler.thisN      = -1;
    handler.thisTrialN = -1;
    handler.thisRepN   = 0;
    handler.nRemaining = nTotal;
    handler._finished  = false;

    // TrialHandler is iterable ([Symbol.iterator]) but has no .next() directly.
    // Create one iterator and advance through it — the arrow functions inside
    // close over `this` (the handler), so state is shared with the for-of loop.
    var _iter = handler[Symbol.iterator]();
    for (var i = 0; i < advanceBy; i++) _iter.next();

    if (handler.nRemaining > 0) {
      // Trials remain — we're at the right resume position, stop skipping.
      window._pp._resumeSkip = false;
    }
    // Else: this loop is fully done. Keep _resumeSkip=true for now to skip
    // inter-loop intro routines. LoopEnd will clear it once _pendingLoops is empty.
  };

  // ── Save checkpoint after each trial completes ───────────────────────────
  window._pp.saveCheckpoint = function (handler, snapshot, psychoJS) {
    if (!handler || !handler.name || !handler._trialSequence) return;
    if (!handler.trialList || handler.trialList.length === 0) return;

    var nTotal = handler.nTotal || (handler.nReps * handler.nStim) || 0;
    // Use the per-trial snapshot's thisN when available. handler.thisN is at
    // nTotal-1 after the scheduling for-of loop and can't be used for progress.
    var rawN = (snapshot && snapshot.thisN !== undefined) ? snapshot.thisN : handler.thisN;
    var completedCount = Math.min(rawN + 1, nTotal);
    console.log('[_pp] saveCheckpoint:', handler.name, 'trial', completedCount, '/', nTotal);

    window._pp.checkpointState[handler.name] = {
      completedCount: completedCount,
      trialSequence:  handler._trialSequence,
    };

    fetch('/api/checkpoint', {
      method:    'POST',
      headers:   { 'Content-Type': 'application/json' },
      keepalive: true,
      body:      JSON.stringify({ studyId: studyId, state: window._pp.checkpointState }),
    }).catch(function () {});

    // ── Per-trial data save for cross-session persistence ─────────────────
    // PsychoJS adds condition variables (from the CSV), loop metadata
    // (trials.thisN etc.), and expInfo only inside nextEntry(). Our injection
    // fires just before nextEntry(), so _currentTrialData only has explicit
    // addData() calls. We supplement it by reading directly from the handler:
    //   - handler.thisTrial      : current conditions row (left_im, angle, ...)
    //   - handler.thisN / thisRepN / thisTrialN / thisIndex: loop counters
    //   - psychoJS.experiment._experimentData: expInfo fields (participant, date…)
    //
    // Two patterns for when nextEntry() fires relative to LoopEndIteration:
    //   A) nextEntry() is inside LoopEndIteration (common): _currentTrialData has data.
    //   B) nextEntry() was called in RoutineEnd before us: _currentTrialData is empty,
    //      rows are in _trialsData but lack condition merge — still supplement them.
    var _exp = (typeof psychoJS !== 'undefined') && psychoJS.experiment;
    if (_exp) {
      // Condition variables from current trial (e.g. left_im, angle, corrAns)
      var _thisTrial = handler.thisTrial || {};
      // Loop metadata mirroring what nextEntry() would add
      var _loopMeta = {};
      _loopMeta[handler.name + '.thisRepN']   = handler.thisRepN;
      _loopMeta[handler.name + '.thisTrialN'] = handler.thisTrialN;
      _loopMeta[handler.name + '.thisN']      = rawN;
      _loopMeta[handler.name + '.thisIndex']  = (handler._trialSequence &&
        handler._trialSequence[handler.thisRepN || 0])
        ? handler._trialSequence[handler.thisRepN || 0][handler.thisTrialN || rawN]
        : undefined;
      _loopMeta[handler.name + '.ran'] = 1;
      // Experiment info (participant, session, date, expName, OS, …)
      var _expData = {};
      try { _expData = _exp._experimentData || _exp._expInfo || {}; } catch(e) {}

      var _curTd = _exp._currentTrialData;
      var _allTd = _exp._trialsData || [];
      var _hasCur = _curTd && Object.keys(_curTd).length > 0;

      function _sendRow(rowData) {
        fetch('/api/trial', {
          method:    'POST',
          headers:   { 'Content-Type': 'application/json' },
          keepalive: true,
          body:      JSON.stringify(Object.assign(
            {}, _thisTrial, _loopMeta, _expData, rowData,
            { studyId: studyId, participantId: participantId, _loopName: handler.name }
          )),
        }).catch(function () {});
      }

      if (_hasCur) {
        // Case A: nextEntry() not yet called — send _currentTrialData.
        // Pre-advance counter so we don't re-send once nextEntry() moves it to _trialsData.
        window._pp._masterSentCount = _allTd.length + 1;
        _sendRow(_curTd);
      } else if (_allTd.length > 0) {
        // Case B: nextEntry() already called — send any new _trialsData rows.
        if (window._pp._masterSentCount === undefined) window._pp._masterSentCount = 0;
        var _newRows = _allTd.slice(window._pp._masterSentCount);
        window._pp._masterSentCount = _allTd.length;
        _newRows.forEach(function(row) { _sendRow(row); });
      }
    }
  };

  // ── Redirect PsychoJS's local-mode download to our server ─────────────────
  var _origClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    var a = this;
    if (a.download && a.href && a.href.startsWith('blob:')) {
      var filename = a.download;
      fetch(a.href)
        .then(function (r) { return r.text(); })
        .then(function (data) {
          window.URL.revokeObjectURL(a.href);
          return fetch('/api/data', {
            method:  'POST',
            headers: { 'Content-Type': 'application/json' },
            body:    JSON.stringify({ studyId: studyId, filename: filename, data: data }),
          });
        })
        .catch(function (err) { console.warn('[_pp] failed to save data:', err); });
      return;
    }
    return _origClick.call(this);
  };

  // ── Auto-dismiss the expInfo dialog ───────────────────────────────────────
  var PID_PATTERN = /participant|worker|subject|prolific/i;

  // PsychoJS 2021.x / 2024.x: #buttonOk, #expDialog, jQuery UI .ui-dialog
  // PsychoJS 2022.x:           #dialogOK,  #experiment-dialog, .dialog-container
  function injectHideStyle() {
    var s = document.createElement('style');
    s.id  = '_pp_hide';
    s.textContent = [
      '#expDialog { visibility: hidden !important; }',
      '.ui-dialog { visibility: hidden !important; }',
      '.ui-widget-overlay { visibility: hidden !important; }',
      '#experiment-dialog { visibility: hidden !important; }',
      '.dialog-container { visibility: hidden !important; }',
    ].join('\n');
    document.head.appendChild(s);
  }

  // Show a full-page "click to begin" splash. Browsers require a real user
  // gesture before granting fullscreen; this click satisfies that requirement.
  // pendingOkBtn holds the #buttonOk reference until the user clicks.
  var pendingOkBtn = null;

  function showClickToBegin() {
    if (document.getElementById('_pp_splash')) return;
    var splash = document.createElement('div');
    splash.id = '_pp_splash';
    splash.style.cssText = [
      'position:fixed', 'inset:0', 'z-index:999999',
      'background:#000', 'color:#fff',
      'display:flex', 'align-items:center', 'justify-content:center',
      'cursor:pointer', 'font-family:sans-serif', 'font-size:1.4em',
    ].join(';');
    splash.textContent = 'Click anywhere to begin';
    splash.addEventListener('click', function () {
      // Real user gesture — request fullscreen first, then click OK.
      var el = document.documentElement;
      var fsReq = el.requestFullscreen || el.webkitRequestFullscreen || el.mozRequestFullScreen;
      if (fsReq) {
        fsReq.call(el).catch(function () {});
      }
      splash.parentNode && splash.parentNode.removeChild(splash);
      if (pendingOkBtn) { pendingOkBtn.click(); pendingOkBtn = null; }
    }, { once: true });
    document.body.appendChild(splash);
  }

  function setupDialogObserver() {
    var dialogObserver = new MutationObserver(function () {
      // Support both PsychoJS 2021.x/2024.x (#buttonOk) and 2022.x (#dialogOK)
      var okBtn = document.getElementById('buttonOk') || document.getElementById('dialogOK');
      if (!okBtn || okBtn.dataset.ppDone) return;
      okBtn.dataset.ppDone = '1';

      // Lock any participant inputs in both old and new dialog styles.
      // Old style: #expDialog input[type="text"] matched by name/id pattern
      // New style: #experiment-dialog input[type="text"] matched by value == participantId
      var inputs = document.querySelectorAll(
        '#expDialog input[type="text"], #experiment-dialog input[type="text"]'
      );
      for (var i = 0; i < inputs.length; i++) {
        var lbl = (inputs[i].name || inputs[i].id || '').toLowerCase();
        if (PID_PATTERN.test(lbl) || inputs[i].value === participantId) {
          inputs[i].value    = participantId;
          inputs[i].readOnly = true;
        }
      }

      // Hide the dialog wrapper. Old style: walk up to .ui-dialog. New style: #experiment-dialog.
      var expDialog   = document.getElementById('expDialog');
      var newDialog   = document.getElementById('experiment-dialog');
      if (expDialog) {
        var wrapper = expDialog.parentElement;
        while (wrapper && !wrapper.classList.contains('ui-dialog')) {
          wrapper = wrapper.parentElement;
        }
        if (wrapper) wrapper.style.visibility = 'hidden';
        var overlay = document.querySelector('.ui-widget-overlay');
        if (overlay) overlay.style.visibility = 'hidden';
      }
      if (newDialog) {
        newDialog.style.visibility = 'hidden';
      }

      // Wait for resources, then hand off to the splash click (real gesture).
      function waitForResources() {
        var msg = document.getElementById('progressMsg');
        if (!msg || msg.textContent.indexOf('all resources downloaded') !== -1) {
          pendingOkBtn = okBtn;
          dialogObserver.disconnect();
          showClickToBegin();
        } else {
          setTimeout(waitForResources, 100);
        }
      }
      waitForResources();
    });

    dialogObserver.observe(document.body, { childList: true, subtree: true });
    setTimeout(function () { dialogObserver.disconnect(); }, 30000);
  }

  // ── Escape key → quit confirmation overlay ───────────────────────────────
  // Capture phase fires before PsychoJS's bubble-phase keydown listener,
  // so stopImmediatePropagation() prevents PsychoJS from ever seeing Escape.
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    if (document.getElementById('_pp_quit_overlay')) return; // already showing

    e.stopImmediatePropagation();
    e.preventDefault();

    var overlay = document.createElement('div');
    overlay.id = '_pp_quit_overlay';
    overlay.style.cssText = [
      'position:fixed', 'inset:0', 'z-index:9999999',
      'background:rgba(0,0,0,0.78)',
      'display:flex', 'align-items:center', 'justify-content:center',
      'font-family:sans-serif',
    ].join(';');

    var box = document.createElement('div');
    box.style.cssText = [
      'background:#1a1a2e', 'color:#eee', 'border-radius:8px',
      'padding:2em 2.5em', 'max-width:380px', 'text-align:center',
      'box-shadow:0 4px 32px rgba(0,0,0,0.7)',
    ].join(';');

    var msg = document.createElement('p');
    msg.textContent = 'Are you sure you want to quit?';
    msg.style.cssText = 'font-size:1.2em;margin:0 0 0.6em;';

    var sub = document.createElement('p');
    sub.textContent = 'You can resume where you left off next time.';
    sub.style.cssText = 'font-size:0.9em;color:#aaa;margin:0 0 1.6em;';

    var btnNo = document.createElement('button');
    btnNo.textContent = 'No, continue';
    btnNo.style.cssText = [
      'margin-right:1em', 'padding:0.6em 1.4em', 'font-size:1em',
      'cursor:pointer', 'border:none', 'border-radius:4px',
      'background:#3a9a6a', 'color:#fff',
    ].join(';');

    var btnYes = document.createElement('button');
    btnYes.textContent = 'Yes, quit';
    btnYes.style.cssText = [
      'padding:0.6em 1.4em', 'font-size:1em',
      'cursor:pointer', 'border:none', 'border-radius:4px',
      'background:#aa4444', 'color:#fff',
    ].join(';');

    box.appendChild(msg);
    box.appendChild(sub);
    box.appendChild(btnNo);
    box.appendChild(btnYes);
    overlay.appendChild(box);
    document.body.appendChild(overlay);

    btnNo.addEventListener('click', function () {
      overlay.parentNode && overlay.parentNode.removeChild(overlay);
      var el = document.documentElement;
      var fsReq = el.requestFullscreen || el.webkitRequestFullscreen || el.mozRequestFullScreen;
      if (fsReq) fsReq.call(el).catch(function () {});
    });

    btnYes.addEventListener('click', function () {
      // Checkpoint is already saved after each trial — just leave.
      // Navigate to the study list; the checkpoint stays intact so they resume next time.
      window.location.href = '/';
    });
  }, true); // capture: true — fires before PsychoJS's bubble-phase listener

  // Inject CSS immediately — document.head is always available from <head>.
  // This must happen before any module scripts run (modules fire before DOMContentLoaded).
  injectHideStyle();

  // The observer needs document.body. If we're in <head>, body isn't parsed yet —
  // wait for DOMContentLoaded (which fires after modules, so dialog is already hidden by CSS).
  if (document.body) {
    setupDialogObserver();
  } else {
    document.addEventListener('DOMContentLoaded', setupDialogObserver);
  }

}());
