import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Routes} from 'discord.js';
import {handleInteraction, replyInteractionError} from '../src/bot.js';
import {COMMANDS} from '../src/commands.js';
import {startRealmLichAlerts} from '../src/realm-liches.js';

const guildId = '1558662335076376578';
const channelId = '1558662335076376579';
const roleId = '1558662335076376580';
const userId = '1558662335076376581';
const epoch = 'a'.repeat(32);
const role = {id: roleId, name: 'pingforliches', permissions: '0', mentionable: true};

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'realm-liches-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const statePath = join(dir, 'levels.sqlite.liches.json');
  const config = {guildId, statePath, log: () => {}, readRealms: async () => ({epoch, realms: []})};
  const roles = [], posts = [];
  config.rest = {
    get: async route => {
      if (route === Routes.guild(guildId)) return {system_channel_id: channelId};
      assert.equal(route, Routes.guildRoles(guildId));
      return roles;
    },
    post: async (route, {body}) => {
      if (route === Routes.guildRoles(guildId)) {
        assert.deepEqual(body, {name: 'pingforliches', mentionable: true, permissions: '0'});
        roles.push(role);
        return role;
      }
      assert.equal(route, Routes.channelMessages(channelId));
      posts.push(body);
      return {id: String(posts.length)};
    },
  };
  return {config, roles, posts};
}

test('Realm Lich announcements use only the role mention and persist once per world and epoch', async t => {
  const {config, roles, posts} = fixture(t);
  const realms = [{world: -3, name: 'Djinn', liches: 1}, {world: 1, name: 'Ogre', liches: 2}];
  let data = {epoch, realms};
  config.readRealms = async () => data;
  const alerts = await startRealmLichAlerts(config);
  await Promise.all([alerts.poll(), alerts.poll()]);
  const suffix = '\n-# Use the /give-ping-for-liches command here in Discord to be added to this role!';
  assert.deepEqual(posts.map(post => post.content), [
    `<@&${roleId}> - the Djinn realm is closing soon! 1 Lich quest remaining.` + suffix,
    `<@&${roleId}> - the Ogre realm is closing soon! 2 Lich quests remaining.` + suffix,
  ]);
  for (const post of posts) {
    assert.deepEqual(post.allowed_mentions, {parse: [], roles: [roleId]});
    assert.equal(post.enforce_nonce, true);
  }
  assert.notEqual(posts[0].nonce, posts[1].nonce);
  assert.deepEqual(JSON.parse(readFileSync(config.statePath, 'utf8')), {epoch, worlds: [-3, 1]});

  const restarted = await startRealmLichAlerts(config);
  assert.deepEqual(roles, [role]);
  data = {epoch, realms: []};
  await restarted.poll();
  data = {epoch, realms};
  await restarted.poll();
  assert.equal(posts.length, 2);
  data = {epoch: 'b'.repeat(32), realms: [realms[0]]};
  await restarted.poll();
  assert.equal(posts.length, 3);
  assert.notEqual(posts[0].nonce, posts[2].nonce);
  assert.deepEqual(JSON.parse(readFileSync(config.statePath, 'utf8')), {epoch: data.epoch, worlds: [-3]});
});

test('Realm Lich startup refuses an unset system channel', async t => {
  const {config} = fixture(t);
  config.rest.get = async route => {
    assert.equal(route, Routes.guild(guildId));
    return {system_channel_id: null};
  };
  await assert.rejects(startRealmLichAlerts(config), /has no system channel/);
});

test('/give-ping-for-liches privately assigns the role once and surfaces failures', async t => {
  const {config, roles} = fixture(t);
  roles.push({...role, mentionable: false});
  const {get} = config.rest;
  const memberRoles = [];
  let grants = 0, patched = false;
  config.rest.get = async route => {
    if (route !== Routes.guildMember(guildId, userId)) return get(route);
    return {roles: memberRoles};
  };
  config.rest.patch = async (route, {body}) => {
    assert.equal(route, Routes.guildRole(guildId, roleId));
    assert.deepEqual(body, {mentionable: true});
    patched = true;
  };
  config.rest.put = async route => {
    assert.equal(route, Routes.guildMemberRole(guildId, userId, roleId));
    grants++;
    memberRoles.push(roleId);
  };
  const alerts = await startRealmLichAlerts(config);
  assert.equal(patched, true);
  const commandName = 'give-ping-for-liches';
  assert.ok(COMMANDS.some(command => command.name === commandName));
  const replies = [];
  const interaction = {guildId, user: {id: userId}, commandName, isChatInputCommand: () => true,
    isRepliable: () => true,
    deferReply: async flags => {assert.deepEqual(flags, {flags: 64}); interaction.deferred = true;},
    editReply: async payload => replies.push(payload.content)};
  const context = {guildId, subscribeToLiches: alerts.subscribe};
  await handleInteraction(interaction, context);
  await handleInteraction(interaction, context);
  assert.equal(grants, 1);
  assert.deepEqual(replies, ['You now have the pingforliches role.', 'You already have the pingforliches role.']);
  memberRoles.pop();
  config.rest.put = async () => {throw new Error('Missing Manage Roles permission');};
  await assert.rejects(handleInteraction(interaction, context), /Missing Manage Roles permission/);
  await replyInteractionError(interaction);
  assert.equal(replies[2], 'Could not complete this command. The error has been logged.');
});
