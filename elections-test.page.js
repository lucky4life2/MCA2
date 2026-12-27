(function () {
  'use strict';

  var STORAGE_KEY = 'mca-election-test-v1';
  var form = document.getElementById('ballot-form');
  var status = document.getElementById('status');
  var results = document.getElementById('results');
  var castButton = document.getElementById('cast-button');
  var closeButton = document.getElementById('close-button');
  var resetButton = document.getElementById('reset-button');

  function loadState() {
    try {
      var parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      return {
        ballots: Array.isArray(parsed.ballots) ? parsed.ballots : [],
        closed: parsed.closed === true
      };
    } catch (error) {
      return { ballots: [], closed: false };
    }
  }

  function saveState(state) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  }

  function selected(name) {
    var input = form.querySelector('input[name="' + name + '"]:checked');
    return input ? input.value : '';
  }

  function tally(ballots, field) {
    return ballots.reduce(function (counts, ballot) {
      counts[ballot[field]] = (counts[ballot[field]] || 0) + 1;
      return counts;
    }, {});
  }

  function esc(text) {
    return String(text).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function resultList(title, counts) {
    var items = Object.keys(counts).sort().map(function (name) {
      return '<li>' + esc(name) + ': ' + counts[name] + '</li>';
    }).join('');
    return '<h3>' + title + '</h3><ul>' + (items || '<li>No test ballots cast.</li>') + '</ul>';
  }

  function render() {
    var state = loadState();
    castButton.disabled = state.closed;
    closeButton.disabled = state.closed;
    if (!state.closed) {
      results.hidden = true;
      results.innerHTML = '';
      return;
    }
    results.hidden = false;
    results.innerHTML =
      '<h3>Test results</h3>' +
      '<p class="test-note">' + state.ballots.length + ' test ballot(s) cast in this browser.</p>' +
      resultList('President', tally(state.ballots, 'president')) +
      resultList('Vice President (pending confirmation)', tally(state.ballots, 'vicePresident')) +
      resultList('Presidential approval poll (non-binding)', tally(state.ballots, 'approval'));
  }

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    var state = loadState();
    if (state.closed) {
      status.textContent = 'The test election is closed.';
      return;
    }
    if (!document.getElementById('eligible-member').checked || !document.getElementById('eligible-in-person').checked) {
      status.textContent = 'Test ballot blocked: both eligibility checks are required.';
      return;
    }
    var ballot = {
      president: selected('president'),
      vicePresident: selected('vice-president'),
      approval: selected('approval')
    };
    if (!ballot.president || !ballot.vicePresident || !ballot.approval) {
      status.textContent = 'Choose one option in each section before casting the test ballot.';
      return;
    }
    state.ballots.push(ballot);
    saveState(state);
    form.reset();
    status.textContent = 'Test ballot recorded in this browser. Results remain hidden until the test election closes.';
    render();
  });

  closeButton.addEventListener('click', function () {
    var state = loadState();
    state.closed = true;
    saveState(state);
    status.textContent = 'Test election closed. Test results are shown below.';
    render();
  });

  resetButton.addEventListener('click', function () {
    localStorage.removeItem(STORAGE_KEY);
    form.reset();
    document.getElementById('eligible-member').checked = false;
    document.getElementById('eligible-in-person').checked = false;
    status.textContent = 'Test reset. No test ballots remain in this browser.';
    render();
  });

  render();
})();
