/* dev-library control panel.
 *
 * Vanilla JS, no build step, no dependencies. The page is served under a strict
 * CSP (no inline script, no inline style), so everything here attaches via
 * addEventListener and bar widths use the generated .w-N classes.
 */
'use strict';

var TOKEN = new URLSearchParams(location.search).get('token') || '';
var state = null;
var activeTab = 'matrix';
var skillFilter = '';

/* ---------- plumbing ---------- */

function api(path, body) {
  var opts = {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'X-DevLib-Token': TOKEN },
  };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  return fetch(path, opts).then(function (res) {
    return res.json().then(function (data) {
      if (!res.ok) throw new Error((data && data.error) || 'request failed');
      return data;
    });
  });
}

var toastTimer = null;
function toast(message, isError) {
  var el = document.getElementById('toast');
  el.textContent = message;
  el.className = isError ? 'toast bad' : 'toast';
  el.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(function () {
    el.hidden = true;
  }, 4200);
}

function el(tag, className, text) {
  var node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}

function badge(text, kind) {
  return el('span', kind ? 'badge ' + kind : 'badge', text);
}

/** Round to the nearest 5 so it lands on one of the generated width classes. */
function widthClass(fraction) {
  var pct = Math.max(0, Math.min(100, Math.round(fraction * 100)));
  return 'w-' + Math.round(pct / 5) * 5;
}

function num(value) {
  return typeof value === 'number' ? value.toLocaleString() : '0';
}

function dialog(title, buildBody) {
  var dlg = document.getElementById('dialog');
  document.getElementById('dialog-title').textContent = title;
  var body = clear(document.getElementById('dialog-body'));
  buildBody(body);
  if (typeof dlg.showModal === 'function') dlg.showModal();
}

/* ---------- top bar ---------- */

function renderStats() {
  var t = state.telemetry;
  var activeServers = state.servers.filter(function (s) {
    return Object.keys(s.enabled).length > 0;
  }).length;
  var tax = state.clients.reduce(function (sum, c) {
    return sum + (c.load ? c.load.estimatedTokenTax : 0);
  }, 0);

  var box = clear(document.getElementById('stats'));
  [
    [t.savingsPercent + '%', 'tokens saved'],
    [num(t.savedTokens), 'tokens not sent'],
    [num(t.invocations), 'router calls'],
    [activeServers + '/' + state.servers.length, 'MCP servers on'],
    ['~' + num(tax), 'tool schema tax'],
    [num(state.skills.length), 'skills indexed'],
  ].forEach(function (pair) {
    var stat = el('div', 'stat');
    stat.appendChild(el('b', null, pair[0]));
    stat.appendChild(el('span', null, pair[1]));
    box.appendChild(stat);
  });
  document.getElementById('version').textContent = 'v' + state.version;
}

/* ---------- panel 1: MCP matrix ---------- */

function renderCaps() {
  var box = clear(document.getElementById('caps'));
  state.clients.forEach(function (client) {
    if (!client.load) return;
    var card = el('div', 'card');
    var row = el('div', 'row');
    row.appendChild(el('strong', null, client.label));
    var tags = el('div', 'badges');
    if (client.toolCap) {
      tags.appendChild(
        badge(
          client.load.activeTools + '/' + client.toolCap + ' tools',
          client.load.status === 'over' ? 'bad' : client.load.status === 'warn' ? 'warn' : 'ok',
        ),
      );
      tags.appendChild(badge(client.toolCapKind + ' cap'));
    } else {
      tags.appendChild(badge(client.load.activeTools + ' tools'));
    }
    if (client.nativeLazyTools) tags.appendChild(badge('lazy tools', 'accent'));
    row.appendChild(tags);
    card.appendChild(row);

    card.appendChild(
      el('div', 'muted small', '~' + num(client.load.estimatedTokenTax) + ' estimated schema tokens'),
    );
    if (client.toolCap) {
      var bar = el('div', 'bar' + (client.load.status === 'over' ? ' over' : client.load.status === 'warn' ? ' warn' : ''));
      var fill = el('i');
      fill.className = widthClass(client.load.utilisation);
      bar.appendChild(fill);
      card.appendChild(bar);
    }
    if (client.load.status === 'over') {
      card.appendChild(
        el('div', 'small', 'Over the cap: tool calling may fail until servers are turned off.'),
      );
    }
    box.appendChild(card);
  });
  if (!box.firstChild) box.appendChild(el('div', 'empty', 'No AI clients detected.'));
}

function renderMatrix() {
  var table = document.getElementById('matrix');
  var body = clear(table.querySelector('tbody'));

  var head = document.createElement('tr');
  head.appendChild(el('th', null, 'Server'));
  head.appendChild(el('th', null, 'Transport'));
  head.appendChild(el('th', null, 'Binary'));
  state.clients.forEach(function (client) {
    var th = el('th', 'center', client.label);
    th.title = client.id;
    head.appendChild(th);
  });
  head.appendChild(el('th', null, 'Actions'));
  body.appendChild(head);

  if (state.servers.length === 0) {
    var emptyRow = document.createElement('tr');
    var cell = el('td', 'empty', 'No MCP servers found yet. Run Re-Scan after configuring one in any AI client.');
    cell.colSpan = state.clients.length + 4;
    emptyRow.appendChild(cell);
    body.appendChild(emptyRow);
    return;
  }

  state.servers.forEach(function (server) {
    var tr = document.createElement('tr');

    var nameCell = el('td');
    nameCell.appendChild(el('div', null, server.id));
    var meta = el('div', 'badges');
    if (server.protocolVersion) meta.appendChild(badge(server.protocolVersion));
    if (server.toolCount) meta.appendChild(badge(server.toolCount + ' tools'));
    if (server.estimatedSchemaTokens) meta.appendChild(badge('~' + num(server.estimatedSchemaTokens) + ' tok'));
    if (server.hasConflict) meta.appendChild(badge(server.variants.length + ' variants', 'warn'));
    if (server.lastHealthOk === true) meta.appendChild(badge('healthy', 'ok'));
    if (server.lastHealthOk === false) meta.appendChild(badge('failing', 'bad'));
    nameCell.appendChild(meta);
    tr.appendChild(nameCell);

    tr.appendChild(el('td', null, server.transport));

    var binCell = el('td');
    if (server.transport === 'stdio') {
      binCell.appendChild(
        badge(
          server.binaryStatus,
          server.binaryStatus === 'ok' ? 'ok' : server.binaryStatus === 'missing' ? 'bad' : 'warn',
        ),
      );
      binCell.appendChild(el('div', 'mono muted', server.resolvedBinaryPath || server.command || ''));
    } else {
      binCell.appendChild(el('div', 'mono muted', server.url || ''));
    }
    tr.appendChild(binCell);

    state.clients.forEach(function (client) {
      var cell = el('td', 'center');
      var sw = el('button', 'switch' + (server.enabled[client.id] ? ' on' : ''));
      sw.type = 'button';
      sw.appendChild(el('i'));
      sw.dataset.act = 'toggle';
      sw.dataset.id = server.id;
      sw.dataset.client = client.id;
      sw.dataset.on = server.enabled[client.id] ? '1' : '';
      if (!client.canWriteMcp) {
        sw.disabled = true;
        sw.title = 'dev-library does not patch this client’s MCP config';
      } else {
        sw.title = (server.enabled[client.id] ? 'Turn off for ' : 'Turn on for ') + client.label;
      }
      cell.appendChild(sw);
      var disabled = server.disabledTools[client.id];
      if (disabled && disabled.length) {
        cell.appendChild(el('div', 'small muted', disabled.length + ' tool(s) off'));
      }
      tr.appendChild(cell);
    });

    var actions = el('td');
    var group = el('div', 'badges');
    group.appendChild(actionButton('Test Ping', 'health', server.id));
    group.appendChild(actionButton('Sync to All', 'sync', server.id));
    if (server.transport === 'stdio' && server.binaryStatus !== 'ok') {
      group.appendChild(actionButton('Pin Path', 'pin', server.id));
    }
    if (server.hasConflict) group.appendChild(actionButton('Variants', 'variants', server.id));
    group.appendChild(actionButton('Secrets', 'secrets', server.id));
    if (server.tools.length) group.appendChild(actionButton('Tools', 'tools', server.id));
    actions.appendChild(group);
    tr.appendChild(actions);

    body.appendChild(tr);
  });
}

function actionButton(label, act, id) {
  var button = el('button', null, label);
  button.type = 'button';
  button.dataset.act = act;
  button.dataset.id = id;
  return button;
}

function renderPresets() {
  var select = clear(document.getElementById('preset'));
  state.presets.all.forEach(function (preset) {
    var option = el('option', null, preset.label + (preset.builtin ? '' : ' (custom)'));
    option.value = preset.id;
    if (preset.id === state.presets.active) option.selected = true;
    select.appendChild(option);
  });
}

/* ---------- panel 2: skills, security, router ---------- */

function renderTrust() {
  var box = clear(document.getElementById('trust'));
  var card = el('div', 'card');
  var row = el('div', 'row');
  var left = el('div');
  left.appendChild(el('div', null, state.workspaceRoot));
  left.appendChild(
    el(
      'div',
      'muted small',
      state.workspaceTrusted
        ? 'Trusted: project-local skills and hooks are active here.'
        : 'Not trusted: project-local skills are indexed but quarantined, never auto-loaded.',
    ),
  );
  row.appendChild(left);
  var button = el('button', state.workspaceTrusted ? 'danger' : 'primary', state.workspaceTrusted ? 'Revoke trust' : 'Trust this workspace');
  button.type = 'button';
  button.dataset.act = 'trust';
  button.dataset.approve = state.workspaceTrusted ? '' : '1';
  row.appendChild(button);
  card.appendChild(row);
  box.appendChild(card);

  if (state.trust.length) {
    var list = el('div', 'card');
    list.appendChild(el('div', 'muted small', 'Approved workspaces'));
    state.trust.forEach(function (entry) {
      var row2 = el('div', 'row');
      row2.appendChild(el('div', 'mono', entry.path));
      var revoke = el('button', 'danger', 'Revoke');
      revoke.type = 'button';
      revoke.dataset.act = 'trust';
      revoke.dataset.path = entry.path;
      revoke.dataset.approve = '';
      row2.appendChild(revoke);
      list.appendChild(row2);
    });
    box.appendChild(list);
  }
}

function renderSkills() {
  var box = clear(document.getElementById('skills'));
  var counts = state.audit;
  var summary = el('div', 'badges');
  summary.appendChild(badge(state.skills.length + ' indexed'));
  if (counts.critical) summary.appendChild(badge(counts.critical + ' critical', 'bad'));
  if (counts.warn) summary.appendChild(badge(counts.warn + ' warnings', 'warn'));
  if (counts.info) summary.appendChild(badge(counts.info + ' notes'));
  if (state.rejectedSkills.length) summary.appendChild(badge(state.rejectedSkills.length + ' rejected', 'warn'));
  box.appendChild(summary);

  var filter = skillFilter.toLowerCase();
  var shown = state.skills.filter(function (skill) {
    return (
      filter === '' ||
      skill.id.toLowerCase().indexOf(filter) !== -1 ||
      skill.summary.toLowerCase().indexOf(filter) !== -1
    );
  });

  if (!shown.length) {
    box.appendChild(el('div', 'empty', 'No skills match.'));
  }

  shown.forEach(function (skill) {
    var card = el('div', 'card');
    var row = el('div', 'row');
    var left = el('div');
    left.appendChild(el('strong', null, skill.id));
    left.appendChild(el('div', 'muted small', skill.summary));
    row.appendChild(left);

    var tags = el('div', 'badges');
    tags.appendChild(badge(skill.mode, skill.mode === 'always' ? 'accent' : null));
    tags.appendChild(badge('p' + skill.priority));
    tags.appendChild(badge(skill.source));
    tags.appendChild(badge(skill.scope));
    tags.appendChild(badge('~' + num(skill.estimatedTokens) + ' tok'));
    if (skill.quarantined) tags.appendChild(badge('quarantined', 'bad'));
    if (skill.resources.length) tags.appendChild(badge(skill.resources.length + ' bundled'));
    row.appendChild(tags);
    card.appendChild(row);

    if (skill.audit.length) {
      var det = el('details');
      det.appendChild(el('summary', 'small', skill.audit.length + ' audit finding(s)'));
      skill.audit.forEach(function (finding) {
        var item = el('div', 'finding ' + finding.severity);
        item.appendChild(el('div', 'small', finding.rule + ': ' + finding.message));
        if (finding.file) {
          item.appendChild(el('div', 'mono muted', finding.file + (finding.line ? ':' + finding.line : '')));
        }
        det.appendChild(item);
      });
      card.appendChild(det);
    }

    if (skill.resources.length) {
      var res = el('details');
      res.appendChild(el('summary', 'small', 'Bundled files (loaded only on request)'));
      skill.resources.forEach(function (resource) {
        var line = el('div', 'row');
        line.appendChild(el('div', 'mono', resource));
        var view = el('button', null, 'View');
        view.type = 'button';
        view.dataset.act = 'resource';
        view.dataset.id = skill.id;
        view.dataset.path = resource;
        line.appendChild(view);
        res.appendChild(line);
      });
      card.appendChild(res);
    }

    card.appendChild(el('div', 'mono muted small', skill.path));
    box.appendChild(card);
  });

  if (state.rejectedSkills.length) {
    var rej = el('div', 'card');
    rej.appendChild(el('strong', null, 'Not indexed'));
    state.rejectedSkills.forEach(function (item) {
      rej.appendChild(el('div', 'mono small', item.path));
      rej.appendChild(el('div', 'muted small', item.errors.join('; ')));
    });
    box.appendChild(rej);
  }
}

function renderRouterResult(data) {
  var box = clear(document.getElementById('router-result'));
  var card = el('div', 'card');
  var tags = el('div', 'badges');
  tags.appendChild(badge(data.workspaceRoot));
  (data.stack || []).forEach(function (tag) {
    tags.appendChild(badge(tag, 'accent'));
  });
  card.appendChild(tags);
  card.appendChild(
    el(
      'div',
      'small',
      'Would inject ~' + num(data.injectedTokens) + ' tokens of ~' + num(data.totalIndexedTokens) + ' indexed.',
    ),
  );

  var table = el('table');
  var head = document.createElement('tr');
  ['Skill', 'Score', 'globs', 'files', 'stack', 'keywords', 'Outcome'].forEach(function (label) {
    head.appendChild(el('th', null, label));
  });
  table.appendChild(head);
  data.scores
    .slice()
    .sort(function (a, b) {
      return b.score - a.score || a.id.localeCompare(b.id);
    })
    .forEach(function (score) {
      var tr = document.createElement('tr');
      tr.appendChild(el('td', null, score.id));
      tr.appendChild(el('td', null, score.score));
      tr.appendChild(el('td', null, score.breakdown.globs));
      tr.appendChild(el('td', null, score.breakdown.files));
      tr.appendChild(el('td', null, score.breakdown.stack));
      tr.appendChild(el('td', null, score.breakdown.keywords));
      var outcome = el('td');
      if (score.rejected) {
        outcome.appendChild(badge(score.rejected, 'warn'));
        if (score.detail) outcome.appendChild(el('div', 'muted small', score.detail));
      } else {
        outcome.appendChild(badge('injected', 'ok'));
      }
      tr.appendChild(outcome);
      table.appendChild(tr);
    });
  var scroll = el('div', 'scroll');
  scroll.appendChild(table);
  card.appendChild(scroll);
  box.appendChild(card);
}

/* ---------- panel 3: processes ---------- */

function renderProcesses() {
  var box = clear(document.getElementById('processes'));
  if (!state.processes.length) {
    box.appendChild(el('div', 'empty', 'No stdio MCP processes are running.'));
    return;
  }
  state.processes.forEach(function (proc) {
    var card = el('div', 'card');
    var row = el('div', 'row');
    var left = el('div');
    left.appendChild(el('strong', null, proc.serverId + ' · pid ' + proc.pid));
    left.appendChild(el('div', 'mono muted small', proc.command + ' ' + proc.args.join(' ')));
    row.appendChild(left);
    var tags = el('div', 'badges');
    tags.appendChild(badge(proc.rssMb + ' MB'));
    if (proc.uptimeSec !== null) tags.appendChild(badge(formatUptime(proc.uptimeSec)));
    if (proc.orphan) tags.appendChild(badge('orphan', 'warn'));
    var kill = el('button', 'danger', 'Kill');
    kill.type = 'button';
    kill.dataset.act = 'kill';
    kill.dataset.pid = String(proc.pid);
    tags.appendChild(kill);
    row.appendChild(tags);
    card.appendChild(row);
    box.appendChild(card);
  });
}

function formatUptime(seconds) {
  if (seconds < 60) return seconds + 's';
  if (seconds < 3600) return Math.floor(seconds / 60) + 'm';
  if (seconds < 86400) return Math.floor(seconds / 3600) + 'h';
  return Math.floor(seconds / 86400) + 'd';
}

/* ---------- panel 4: clients, packs, backups ---------- */

function renderClients() {
  var box = clear(document.getElementById('clients'));
  var grid = el('div', 'grid');
  state.clients.forEach(function (client) {
    var card = el('div', 'card');
    card.appendChild(el('strong', null, client.label));
    var tags = el('div', 'badges');
    tags.appendChild(badge(client.format));
    tags.appendChild(badge(client.rootKey));
    tags.appendChild(badge('hook: ' + (client.bridge.hook === null ? 'n/a' : client.bridge.hook ? 'on' : 'off'), client.bridge.hook ? 'ok' : null));
    tags.appendChild(badge('mcp: ' + (client.bridge.mcp ? 'on' : 'off'), client.bridge.mcp ? 'ok' : null));
    tags.appendChild(badge('rule: ' + (client.bridge.rule ? 'on' : 'off'), client.bridge.rule ? 'ok' : null));
    if (client.requiresRestart) tags.appendChild(badge('restart to apply', 'warn'));
    if (!client.canWriteMcp) tags.appendChild(badge('read-only', 'warn'));
    card.appendChild(tags);
    client.configs.forEach(function (config) {
      card.appendChild(el('div', 'mono muted small', config));
    });
    grid.appendChild(card);
  });
  box.appendChild(grid);
  if (!state.clients.length) box.appendChild(el('div', 'empty', 'No AI clients detected.'));
}

function renderRuntimes() {
  var box = clear(document.getElementById('runtimes'));
  var grid = el('div', 'grid');
  Object.keys(state.runtimes).forEach(function (name) {
    var info = state.runtimes[name];
    var card = el('div', 'card');
    var row = el('div', 'row');
    row.appendChild(el('strong', null, name));
    row.appendChild(badge(info.status, info.status === 'ok' ? 'ok' : 'warn'));
    card.appendChild(row);
    card.appendChild(el('div', 'mono muted small', info.path || 'not found'));
    grid.appendChild(card);
  });
  box.appendChild(grid);
}

function renderBackups() {
  var box = clear(document.getElementById('backups'));
  box.appendChild(el('div', 'muted small', state.backupCount + ' original file(s) captured in ' + state.dataDir));
  if (!state.backups.length) {
    box.appendChild(el('div', 'empty', 'No config backups yet.'));
    return;
  }
  var table = el('table');
  var head = document.createElement('tr');
  ['When', 'Original', 'Note'].forEach(function (label) {
    head.appendChild(el('th', null, label));
  });
  table.appendChild(head);
  state.backups.forEach(function (record) {
    var tr = document.createElement('tr');
    tr.appendChild(el('td', 'small', record.at));
    tr.appendChild(el('td', 'mono small', record.original));
    tr.appendChild(el('td', 'small', record.createdByUs ? 'created by dev-library' : 'backed up'));
    table.appendChild(tr);
  });
  var scroll = el('div', 'scroll');
  scroll.appendChild(table);
  box.appendChild(scroll);
}

/* ---------- render all ---------- */

function renderAll() {
  if (!state) return;
  renderStats();
  renderCaps();
  renderMatrix();
  renderPresets();
  renderTrust();
  renderSkills();
  renderProcesses();
  renderClients();
  renderRuntimes();
  renderBackups();
}

function refresh() {
  return api('/api/state')
    .then(function (data) {
      state = data;
      renderAll();
    })
    .catch(function (err) {
      toast(err.message, true);
    });
}

/* ---------- actions ---------- */

var HANDLERS = {
  rescan: function () {
    return api('/api/rescan', {}).then(function () {
      toast('Re-scanned and re-bridged.');
      return refresh();
    });
  },
  refresh: refresh,
  toggle: function (data) {
    return api('/api/toggle', {
      id: data.id,
      clientId: data.client,
      enabled: !data.on,
    }).then(function () {
      return refresh();
    });
  },
  health: function (data) {
    return api('/api/health', { id: data.id }).then(function (res) {
      var result = res.result;
      dialog('Health check: ' + data.id, function (body) {
        var tags = el('div', 'badges');
        tags.appendChild(badge(result.ok ? 'ok' : 'failed', result.ok ? 'ok' : 'bad'));
        tags.appendChild(badge(result.transport));
        if (result.protocolVersion) tags.appendChild(badge(result.protocolVersion));
        if (result.httpStatus) tags.appendChild(badge('HTTP ' + result.httpStatus));
        if (result.exitCode !== null && result.exitCode !== undefined) {
          tags.appendChild(badge('exit ' + result.exitCode));
        }
        tags.appendChild(badge(result.durationMs + ' ms'));
        body.appendChild(tags);
        if (result.error) body.appendChild(el('p', null, result.error));
        if (result.tools && result.tools.length) {
          body.appendChild(el('p', 'small', result.toolCount + ' tools, ~' + num(result.estimatedSchemaTokens) + ' estimated schema tokens'));
          body.appendChild(el('pre', null, result.tools.map(function (tool) {
            return tool.name + '  ~' + tool.estimatedTokens + ' tok';
          }).join('\n')));
        }
        if (result.stderr) {
          body.appendChild(el('p', 'small muted', 'stderr (secrets redacted)'));
          body.appendChild(el('pre', null, result.stderr));
        }
      });
      return refresh();
    });
  },
  sync: function (data) {
    return api('/api/sync-all', { id: data.id }).then(function () {
      toast('Synced ' + data.id + ' to every writable client.');
      return refresh();
    });
  },
  pin: function (data) {
    return api('/api/pin-path', { id: data.id }).then(function (res) {
      toast('Pinned ' + data.id + ' to ' + res.resolved);
      return refresh();
    });
  },
  variants: function (data) {
    var server = state.servers.filter(function (s) {
      return s.id === data.id;
    })[0];
    dialog('Conflicting definitions: ' + data.id, function (body) {
      body.appendChild(
        el('p', 'small muted', 'These definitions were all found on this machine. Pick the one dev-library should treat as canonical.'),
      );
      server.variants.forEach(function (variant) {
        var card = el('div', 'card');
        var row = el('div', 'row');
        var left = el('div');
        left.appendChild(el('div', 'mono', variant.summary));
        variant.sources.forEach(function (source) {
          left.appendChild(el('div', 'mono muted small', source));
        });
        row.appendChild(left);
        if (variant.index === server.canonicalVariant) {
          row.appendChild(badge('canonical', 'ok'));
        } else {
          var pick = el('button', 'primary', 'Use this');
          pick.type = 'button';
          pick.dataset.act = 'canonical';
          pick.dataset.id = data.id;
          pick.dataset.index = String(variant.index);
          row.appendChild(pick);
        }
        card.appendChild(row);
        body.appendChild(card);
      });
    });
    return Promise.resolve();
  },
  canonical: function (data) {
    return api('/api/canonical', { id: data.id, index: Number(data.index) }).then(function () {
      document.getElementById('dialog').close();
      toast('Canonical definition updated.');
      return refresh();
    });
  },
  secrets: function (data) {
    var server = state.servers.filter(function (s) {
      return s.id === data.id;
    })[0];
    dialog('Environment and headers: ' + data.id, function (body) {
      var fields = server.transport === 'stdio' ? server.env : server.headers;
      var kind = server.transport === 'stdio' ? 'env' : 'headers';
      var keys = Object.keys(fields);
      if (!keys.length) {
        body.appendChild(el('div', 'empty', 'Nothing configured.'));
        return;
      }
      keys.forEach(function (key) {
        var row = el('div', 'row');
        row.appendChild(el('div', 'mono', key));
        var right = el('div', 'badges');
        var value = el('span', 'mono', fields[key].value);
        right.appendChild(value);
        if (fields[key].masked) {
          var reveal = el('button', null, 'Reveal');
          reveal.type = 'button';
          reveal.addEventListener('click', function () {
            api('/api/reveal', { id: data.id, key: key, kind: kind })
              .then(function (res) {
                value.textContent = res.value === null ? '(unset)' : res.value;
                reveal.remove();
              })
              .catch(function (err) {
                toast(err.message, true);
              });
          });
          right.appendChild(reveal);
        }
        row.appendChild(right);
        body.appendChild(row);
      });
    });
    return Promise.resolve();
  },
  tools: function (data) {
    var server = state.servers.filter(function (s) {
      return s.id === data.id;
    })[0];
    dialog('Tools: ' + data.id, function (body) {
      body.appendChild(
        el('p', 'small muted', 'Per-client disable lists are honoured by clients that support them (Windsurf, Codex).'),
      );
      var capable = state.clients.filter(function (client) {
        return client.supportsDisabledTools && server.enabled[client.id];
      });
      server.tools.forEach(function (tool) {
        var row = el('div', 'row');
        var left = el('div');
        left.appendChild(el('div', 'mono', tool.name));
        left.appendChild(el('div', 'muted small', '~' + tool.estimatedTokens + ' estimated tokens'));
        row.appendChild(left);
        var right = el('div', 'badges');
        capable.forEach(function (client) {
          var off = (server.disabledTools[client.id] || []).indexOf(tool.name) !== -1;
          var button = el('button', off ? 'danger' : null, (off ? 'Off in ' : 'On in ') + client.label);
          button.type = 'button';
          button.addEventListener('click', function () {
            var current = (server.disabledTools[client.id] || []).slice();
            var next = off
              ? current.filter(function (name) {
                  return name !== tool.name;
                })
              : current.concat([tool.name]);
            api('/api/disabled-tools', { id: server.id, clientId: client.id, tools: next })
              .then(function () {
                document.getElementById('dialog').close();
                toast('Updated disabled tools for ' + client.label + '.');
                return refresh();
              })
              .catch(function (err) {
                toast(err.message, true);
              });
          });
          right.appendChild(button);
        });
        row.appendChild(right);
        body.appendChild(row);
      });
      if (!capable.length) {
        body.appendChild(el('div', 'muted small', 'No enabled client supports per-tool disabling.'));
      }
    });
    return Promise.resolve();
  },
  'preset-apply': function () {
    var preset = document.getElementById('preset').value;
    return api('/api/preset/apply', { preset: preset }).then(function (res) {
      toast('Preset applied: ' + res.applied.length + ' server(s) on.');
      return refresh();
    });
  },
  kill: function (data) {
    return api('/api/kill', { pid: Number(data.pid) }).then(function (res) {
      toast('pid ' + data.pid + ': ' + res.result.outcome, res.result.outcome === 'failed');
      return refresh();
    });
  },
  trust: function (data) {
    var payload = { approve: data.approve === '1' };
    if (data.path) payload.path = data.path;
    return api('/api/trust', payload).then(function () {
      toast(payload.approve ? 'Workspace trusted.' : 'Trust revoked.');
      return refresh();
    });
  },
  'router-test': function () {
    return api('/api/router-test', {
      cwd: document.getElementById('router-cwd').value || state.workspaceRoot,
      prompt: document.getElementById('router-prompt').value,
    }).then(renderRouterResult);
  },
  resource: function (data) {
    return api('/api/resource?id=' + encodeURIComponent(data.id) + '&path=' + encodeURIComponent(data.path)).then(
      function (res) {
        dialog(data.id + ' · ' + data.path, function (body) {
          body.appendChild(el('pre', null, res.text));
        });
      },
    );
  },
  'pack-export': function () {
    return api('/api/pack/export', {}).then(function (res) {
      dialog('Pack exported', function (body) {
        body.appendChild(el('p', 'mono', res.file));
        body.appendChild(el('p', null, res.servers + ' server(s), ' + res.skills + ' skill(s).'));
        if (res.placeholders.length) {
          body.appendChild(el('p', 'small', 'Secrets were replaced with placeholders: ' + res.placeholders.join(', ')));
        }
        if (res.skipped.length) {
          body.appendChild(el('p', 'small muted', 'Left out:'));
          res.skipped.forEach(function (item) {
            body.appendChild(el('div', 'small', item.kind + ' ' + item.id + ': ' + item.reason));
          });
        }
      });
    });
  },
  'pack-import': function () {
    dialog('Import a pack', function (body) {
      var input = el('input');
      input.type = 'text';
      input.placeholder = 'Absolute path to .devlib-pack.json';
      body.appendChild(input);
      var go = el('button', 'primary', 'Import');
      go.type = 'button';
      go.addEventListener('click', function () {
        api('/api/pack/import', { path: input.value })
          .then(function (res) {
            clear(body);
            body.appendChild(el('p', null, res.servers.length + ' server(s) read, ' + res.skillsWritten.length + ' skill(s) written.'));
            body.appendChild(el('p', 'small muted', 'Exported from ' + res.sourcePlatform + '; binary paths were re-resolved for this machine.'));
            if (res.needsInput.length) {
              body.appendChild(el('p', 'small', 'Set these environment variables, then re-scan: ' + res.needsInput.join(', ')));
            }
            return refresh();
          })
          .catch(function (err) {
            toast(err.message, true);
          });
      });
      body.appendChild(go);
    });
    return Promise.resolve();
  },
  restore: function () {
    return api('/api/restore', {}).then(function (res) {
      toast('Restored ' + res.results.length + ' original file(s).');
      return refresh();
    });
  },
  'dialog-close': function () {
    document.getElementById('dialog').close();
    return Promise.resolve();
  },
};

document.addEventListener('click', function (event) {
  var target = event.target.closest('[data-act]');
  if (!target) return;
  var handler = HANDLERS[target.dataset.act];
  if (!handler) return;
  event.preventDefault();
  target.disabled = true;
  Promise.resolve(handler(Object.assign({}, target.dataset)))
    .catch(function (err) {
      toast(err.message, true);
    })
    .then(function () {
      target.disabled = false;
    });
});

document.getElementById('tabs').addEventListener('click', function (event) {
  var tab = event.target.closest('.tab');
  if (!tab) return;
  activeTab = tab.dataset.tab;
  Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (node) {
    node.classList.toggle('active', node.dataset.tab === activeTab);
  });
  Array.prototype.forEach.call(document.querySelectorAll('.panel'), function (node) {
    node.classList.toggle('active', node.id === 'panel-' + activeTab);
  });
});

document.getElementById('skill-filter').addEventListener('input', function (event) {
  skillFilter = event.target.value;
  renderSkills();
});

/* Heartbeat: the server exits ten seconds after this stream drops, which is
 * what keeps background memory at zero when the window is closed. */
function connectEvents() {
  var source = new EventSource('/api/events?token=' + encodeURIComponent(TOKEN));
  source.addEventListener('error', function () {
    // The server has gone; stop retrying so the page does not spin.
    source.close();
  });
}

refresh().then(function () {
  document.getElementById('router-cwd').value = state ? state.workspaceRoot : '';
  connectEvents();
});
