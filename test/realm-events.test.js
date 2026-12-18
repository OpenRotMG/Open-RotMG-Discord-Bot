import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Routes} from 'discord.js';
import {startRealmEventAlerts} from '../src/realm-events.js';

const channelId = '1558662335076376579';
const epoch = 'a'.repeat(32);

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'realm-events-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const posts = [];
  const config = {channelId, statePath: join(dir, 'levels.sqlite.events.json'), log: () => {},
    readEvents: async () => ({epoch, events: []}),
    rest: {post: async (route, {body}) => {
      assert.equal(route, Routes.channelMessages(channelId));
      posts.push(body);
      return {id: String(posts.length)};
    }}};
  return {config, posts};
}

test('Realm event announcements post without pings once per event and epoch', async t => {
  const {config, posts} = fixture(t);
  const events = [{id: 7, world: -3, realm: 'Djinn', event: 'Grand Sphinx'},
    {id: 7, world: 1, realm: 'Ogre', event: 'Skull Shrine'}];
  let data = {epoch, events};
  config.readEvents = async () => data;
  const logged = [];
  config.log = (event, fields) => logged.push({event, ...fields});
  const alerts = startRealmEventAlerts(config);
  await Promise.all([alerts.poll(), alerts.poll()]);
  assert.deepEqual(logged.map(entry => [entry.event, entry.name]), [
    ['realm_event_announced', 'Grand Sphinx'], ['realm_event_announced', 'Skull Shrine']]);
  assert.deepEqual(posts.map(post => post.content), [
    '**Grand Sphinx** has appeared in the Djinn realm!',
    '**Skull Shrine** has appeared in the Ogre realm!',
  ]);
  for (const post of posts) {
    assert.deepEqual(post.allowed_mentions, {parse: []});
    assert.equal(post.enforce_nonce, true);
  }
  assert.notEqual(posts[0].nonce, posts[1].nonce);
  assert.deepEqual(JSON.parse(readFileSync(config.statePath, 'utf8')), {epoch, events: ['-3:7', '1:7']});

  const restarted = startRealmEventAlerts(config);
  data = {epoch, events: []};
  await restarted.poll();
  data = {epoch, events};
  await restarted.poll();
  assert.equal(posts.length, 2);
  data = {epoch: 'b'.repeat(32), events: [events[0]]};
  await restarted.poll();
  assert.equal(posts.length, 3);
  assert.notEqual(posts[0].nonce, posts[2].nonce);
  assert.deepEqual(JSON.parse(readFileSync(config.statePath, 'utf8')), {epoch: data.epoch, events: ['-3:7']});
});

test('Realm event alerts refuse an invalid channel or malformed feed', async t => {
  const {config} = fixture(t);
  assert.throws(() => startRealmEventAlerts({...config, channelId: undefined}), /Invalid Realm event alert channel/);
  config.readEvents = async () => ({epoch, events: [{id: 1, world: -3, realm: 'Djinn'}]});
  await assert.rejects(startRealmEventAlerts(config).poll(), /Malformed Realm event alert response/);
});
