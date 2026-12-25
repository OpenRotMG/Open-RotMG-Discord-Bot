import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {serverAlerts} from '../src/alerts.js';

test('reports a failed bot-population worker instead of treating the incident feed as malformed', async () => {
  const sent = [], logs = [];
  const incident = {id: '44396-1795815247262', unix_ms: 1795815247262, process: 44396, revision: '096a695fa98a2d9d355e1fd7a19b4bf7f1f05d91', component: 'bot-population', failure: 'failed', location: null, context: {world: null, tick: null, npc: null}};
  const responses = {health: {tick: 1, process: 2, uptime_seconds: 3, paused: false}, incident: {incident}};
  const alerts = serverAlerts({
    rest: {post: async (_, {body}) => { sent.push(body.content); return {id: '1575964069192540253'}; }},
    channelId: '1560433709088383026', guildId: 'guild', healthUrl: 'health', incidentUrl: 'incident', token: 'token',
    statePath: join(mkdtempSync(join(tmpdir(), 'alerts-')), 'state.json'),
    log: (event, data) => logs.push([event, data]),
    request: async url => ({ok: true, json: async () => responses[url]}),
  });
  await alerts.poll();
  assert.deepEqual(logs.filter(([event]) => event === 'server_incident_read_failed'), []);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /Critical bot-population worker failed/);
});

test('warns about slow Realms and low disk at most hourly, across bot restarts', async () => {
  const sent = [];
  const GiB = 1024 ** 3;
  let time = 1797900000000, tick = 0, slowest = 50000, free = 5 * GiB;
  const config = {
    rest: {post: async (_, {body}) => { sent.push(body.content); return {id: '1575964069192540253'}; }},
    channelId: '1560433709088383026', guildId: 'guild', healthUrl: 'health', incidentUrl: 'incident', token: 'token',
    statePath: join(mkdtempSync(join(tmpdir(), 'alerts-')), 'state.json'),
    log: () => {}, now: () => time, freeBytes: () => free,
    request: async url => ({ok: true, json: async () => url === 'incident' ? {incident: null}
      : {tick: ++tick, process: 2, uptime_seconds: 3, paused: false, players: 11, revision: 'abc', busiest_realm_tick_mean_us: slowest}}),
  };
  let alerts = serverAlerts(config);
  await alerts.poll();
  assert.deepEqual(sent, [], 'the limits themselves are healthy');
  slowest = 136900; free = 1.7 * GiB;
  await alerts.poll();
  assert.equal(sent.length, 2);
  assert.match(sent[0], /Realm is running slow: 137 ms per tick.*Players online: 11/);
  assert.match(sent[1], /Low disk: 1\.7 GiB free/);
  alerts = serverAlerts(config);
  time += 3599999;
  await alerts.poll();
  assert.equal(sent.length, 2);
  time += 1;
  await alerts.poll();
  assert.equal(sent.length, 4);
});

test('warns when a backup fails or is late, not while one runs or after a reboot', async () => {
  const sent = [];
  let time = 1797998400000, progress = 'ActiveState=inactive\nExecMainExitTimestamp=@1797995071';
  const alerts = serverAlerts({
    rest: {post: async (_, {body}) => { sent.push(body.content); return {id: '1575964069192540253'}; }},
    channelId: '1560433709088383026', guildId: 'guild', healthUrl: 'health', incidentUrl: 'incident', token: 'token',
    statePath: join(mkdtempSync(join(tmpdir(), 'alerts-')), 'state.json'), log: () => {}, now: () => time,
    readBackups: async () => `ExecMainExitTimestamp=\nId=openrotmg-backup.service\nActiveState=activating\n\nId=openrotmg-progress-backup.service\n${progress}\n`,
  });
  await alerts.checkBackups();
  assert.deepEqual(sent, []);
  time = (1797995071 + 27 * 3600) * 1000;
  await alerts.checkBackups();
  assert.equal(sent.length, 1);
  assert.match(sent[0], /player progress backup is late: it last finished 27 hours ago/);
  time += 3600000;
  progress = 'ActiveState=failed\nExecMainExitTimestamp=@1797995071';
  await alerts.checkBackups();
  assert.match(sent[1], /player progress backup failed and is out of retries/);
  progress = 'LoadState=not-found';
  await assert.rejects(alerts.checkBackups(), /Unexpected backup status/);
});

test('reports each failed newest deploy once and ignores running or superseded ones', async () => {
  const sent = [], runs = {Server: {id: 1, conclusion: 'failure'}, Client: {id: 2, conclusion: null}, Website: {id: 3, conclusion: 'success'}, 'Discord-Bot': {id: 4, conclusion: 'cancelled'}};
  const config = {
    rest: {post: async (_, {body}) => { sent.push(body.content); return {id: '1575964069192540253'}; }},
    channelId: '1560433709088383026', guildId: 'guild', healthUrl: 'health', incidentUrl: 'incident', token: 'token',
    statePath: join(mkdtempSync(join(tmpdir(), 'alerts-')), 'state.json'), log: () => {},
    request: async (url, {headers}) => {
      assert.deepEqual(headers, {}, 'the game link token never leaves for GitHub');
      const run = runs[/Open-RotMG-([\w-]+)\/actions\/workflows\/deploy\.yml\/runs\?branch=main&per_page=1$/.exec(url)[1]];
      return {ok: true, json: async () => ({workflow_runs: [{run_attempt: 1, head_sha: '0e50ebdeac04', html_url: `https://github.com/run/${run.id}`, ...run}]})};
    },
  };
  await serverAlerts(config).checkDeploys();
  assert.equal(sent.length, 1);
  assert.match(sent[0], /latest Server deploy failed.*0e50ebde\n<https:\/\/github\.com\/run\/1>/);
  await serverAlerts(config).checkDeploys();
  assert.equal(sent.length, 1, 'not repeated after a bot restart');
  runs.Server.id = 5;
  await serverAlerts(config).checkDeploys();
  assert.equal(sent.length, 2);
});

test('warns when three games fail to load within an hour, counting each server process separately', async () => {
  const sent = [];
  let time = 1797900000000, tick = 0, process = 2, failures = 40;
  const alerts = serverAlerts({
    rest: {post: async (_, {body}) => { sent.push(body.content); return {id: '1575964069192540253'}; }},
    channelId: '1560433709088383026', guildId: 'guild', healthUrl: 'health', incidentUrl: 'incident', token: 'token',
    statePath: join(mkdtempSync(join(tmpdir(), 'alerts-')), 'state.json'), log: () => {}, now: () => time, freeBytes: () => 9e10,
    request: async url => ({ok: true, json: async () => url === 'incident' ? {incident: null}
      : {tick: ++tick, process, uptime_seconds: 3, paused: false, client_load_failures: failures}}),
  });
  await alerts.poll();
  process = 3; failures = 2;
  await alerts.poll();
  time += 1800000; failures = 4;
  await alerts.poll();
  time += 1800001; failures = 6;
  await alerts.poll();
  assert.deepEqual(sent, [], 'two an hour is quiet, and a restart is not a rise');
  failures = 7;
  await alerts.poll();
  assert.equal(sent.length, 1);
  assert.match(sent[0], /3 games failed to load/);
});
