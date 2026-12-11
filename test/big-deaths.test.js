import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Routes} from 'discord.js';
import {startBigDeathAlerts} from '../src/big-deaths.js';

const guildId = '1558662335076376578';
const channelId = '1558662335076376579';
const death = {character: 1, account: 2, name: 'Dezenuts', class: 'Wizard', level: 20,
  maxed: 6, fame: 2710, killed_by: 'Medusa', hp_lost_last_second: 628, died_at: 1781000000, cheater: false};

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'big-deaths-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const statePath = join(dir, 'levels.sqlite.deaths.json');
  const names = ['grave_lv1', 'grave_lv2', 'grave_lv20', 'grave_1of8', 'grave_2of8', 'grave_3of8',
    'grave_4of8', 'grave_5of8', 'grave_6of8', 'grave_7of8', 'grave_8of8'];
  const emojis = names.map((name, i) => ({name, id: String(1558662335076376580n + BigInt(i)), available: true}));
  const posts = [], reactions = [], logs = [], errors = [];
  const f = {feed: {deaths: []}};
  const config = {guildId, channelId, statePath, readDeaths: async () => f.feed,
    log: (...args) => logs.push(args), error: (...args) => errors.push(args), rest: {
      get: async route => {
        assert.equal(route, Routes.guildEmojis(guildId));
        return emojis;
      },
      post: async (route, {body}) => {
        assert.equal(route, Routes.channelMessages(channelId));
        posts.push(body);
        return {id: String(posts.length)};
      },
      put: async route => { reactions.push(route); },
    }};
  return Object.assign(f, {config, emojis, posts, reactions, logs, errors,
    seen: () => JSON.parse(readFileSync(statePath, 'utf8')).characters});
}

test('big-death first poll baselines the existing feed without posting, including after a bot restart', async t => {
  const f = fixture(t);
  f.feed = {deaths: [death, {...death, character: 2, fame: 17}]};
  await (await startBigDeathAlerts(f.config)).poll();
  await (await startBigDeathAlerts(f.config)).poll();
  assert.deepEqual(f.posts, []);
  assert.deepEqual(f.seen(), [1, 2]);
  assert.deepEqual(f.logs.filter(([event]) => event === 'big_death_baseline'), [['big_death_baseline', {count: 2}]]);
});

test('big-death announcements format grave emojis, filter at 400 fame, and persist dedupe', async t => {
  const f = fixture(t);
  const alerts = await startBigDeathAlerts(f.config);
  await alerts.poll();
  const deaths = [death, {...death, character: 2, name: 'Alice', class: 'Rogue', maxed: 0, fame: 400},
    {...death, character: 3, fame: 399}, {...death, character: 4, fame: 12},
    {...death, character: 5, level: 1, maxed: 0}, {...death, character: 6, level: 19, maxed: 0}];
  f.feed = {deaths};
  await Promise.all([alerts.poll(), alerts.poll()]);
  assert.deepEqual(f.posts.map(post => post.content), [
    '**Dezenuts** the Wizard has died to Medusa! Lost 628 HP in their last second alive. 6/8, 2710 fame.',
    '**Alice** the Rogue has died to Medusa! Lost 628 HP in their last second alive. 0/8, 400 fame.',
    '**Dezenuts** the Wizard has died to Medusa! Lost 628 HP in their last second alive. 0/8, 2710 fame.',
    '**Dezenuts** the Wizard has died to Medusa! Lost 628 HP in their last second alive. 0/8, 2710 fame.',
  ]);
  const react = (id, grave) => Routes.channelMessageOwnReaction(channelId, id, encodeURIComponent(grave));
  assert.deepEqual(f.reactions, [react('1', 'grave_6of8:1558662335076376588'), react('2', 'grave_lv20:1558662335076376582'),
    react('3', 'grave_lv1:1558662335076376580'), react('4', 'grave_lv2:1558662335076376581')]);
  for (const post of f.posts) {
    assert.deepEqual(post.allowed_mentions, {parse: []});
    assert.equal(post.enforce_nonce, true);
  }
  assert.deepEqual(f.posts.map(post => post.nonce), ['death:1', 'death:2', 'death:5', 'death:6']);
  assert.deepEqual(f.seen(), [1, 2, 3, 4, 5, 6]);

  await alerts.poll();
  const restarted = await startBigDeathAlerts(f.config);
  f.feed = {deaths: []};
  await restarted.poll();
  f.feed = {deaths};
  await restarted.poll();
  assert.equal(f.posts.length, 4);
  assert.deepEqual(f.logs.filter(([event]) => event === 'big_death_skipped_small'), [['big_death_skipped_small', {count: 2}]]);
  assert.deepEqual(f.logs.filter(([event]) => event === 'big_death_announced').map(([, fields]) => fields), [
    {character: 1, name: 'Dezenuts', fame: 2710, messageId: '1'},
    {character: 2, name: 'Alice', fame: 400, messageId: '2'},
    {character: 5, name: 'Dezenuts', fame: 2710, messageId: '3'},
    {character: 6, name: 'Dezenuts', fame: 2710, messageId: '4'},
  ]);
});

test('big-death send failure logs the reserved character and never reposts it', async t => {
  const f = fixture(t);
  const {post} = f.config.rest;
  const failure = new Error('Discord request timed out');
  let attempts = 0;
  f.config.rest.post = async (route, payload) => {
    if (payload.body.nonce !== 'death:1') return post(route, payload);
    attempts++;
    assert.deepEqual(f.seen(), [1]);
    throw failure;
  };
  const alerts = await startBigDeathAlerts(f.config);
  await alerts.poll();
  f.feed = {deaths: [death, {...death, character: 2}]};
  await alerts.poll();
  await alerts.poll();
  await (await startBigDeathAlerts(f.config)).poll();
  assert.equal(attempts, 1);
  assert.deepEqual(f.seen(), [1, 2]);
  assert.deepEqual(f.posts.map(post => post.nonce), ['death:2']);
  assert.deepEqual(f.errors, [['big_death_announce_failed', failure, {character: 1, name: 'Dezenuts', fame: 2710}]]);
});

test('big-death state retains only the latest 1000 seen character IDs', async t => {
  const f = fixture(t);
  const alerts = await startBigDeathAlerts(f.config);
  await alerts.poll();
  for (let batch = 0; batch <= 10; batch++) {
    f.feed = {deaths: Array.from({length: 100}, (_, i) => ({...death, fame: 0, character: batch * 100 + i + 1}))};
    await alerts.poll();
  }
  assert.deepEqual(f.seen(), Array.from({length: 1000}, (_, i) => i + 101));
  assert.deepEqual(f.posts, []);
});

test('big-death polls reject malformed feeds without saving the baseline', async t => {
  const f = fixture(t);
  const alerts = await startBigDeathAlerts(f.config);
  const invalid = [null, {}, {deaths: {}}, {deaths: [null]}, {deaths: Array(101).fill(death)},
    ...Object.keys(death).map(field => ({deaths: [{...death, [field]: undefined}]})),
    ...[{cheater: 'yes'}, {character: 1.5}, {name: 12}, {maxed: -1}, {maxed: 9}, {fame: '400'}, {died_at: Infinity}]
      .map(fields => ({deaths: [{...death, ...fields}]}))];
  for (const feed of invalid) {
    f.feed = feed;
    await assert.rejects(alerts.poll(), {message: 'Malformed death feed response'});
  }
  assert.equal(existsSync(f.config.statePath), false);
  assert.deepEqual(f.posts, []);
});

test('big-death startup rejects a missing required guild emoji', async t => {
  const f = fixture(t);
  f.emojis.pop();
  await assert.rejects(startBigDeathAlerts(f.config), /exactly one available grave_8of8 emoji/);
});

test('big-death announcements use grave emojis re-uploaded after startup', async t => {
  const f = fixture(t);
  const alerts = await startBigDeathAlerts(f.config);
  await alerts.poll();
  // Live Dec 7: the graves were re-uploaded with new IDs and a cached ID posted as plain text.
  f.emojis.find(emoji => emoji.name === 'grave_6of8').id = '1579584927509385336';
  f.feed = {deaths: [death]};
  await alerts.poll();
  assert.deepEqual(f.reactions, [Routes.channelMessageOwnReaction(channelId, '1', encodeURIComponent('grave_6of8:1579584927509385336'))]);
});

test('big-death announcements skip marked cheaters entirely', async t => {
  const f = fixture(t);
  const alerts = await startBigDeathAlerts(f.config);
  await alerts.poll();
  f.feed = {deaths: [{...death, cheater: true}, {...death, character: 2}]};
  await alerts.poll();
  assert.deepEqual(f.posts.map(post => post.nonce), ['death:2']);
  assert.deepEqual(f.seen(), [1, 2]);
  assert.deepEqual(f.logs.filter(([event]) => event === 'big_death_skipped_cheater'),
    [['big_death_skipped_cheater', {character: 1, name: 'Dezenuts', fame: 2710}]]);
  assert.deepEqual(f.errors, []);
});
