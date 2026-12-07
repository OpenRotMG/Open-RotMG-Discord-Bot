import {createHash} from 'node:crypto';
import {readFileSync, renameSync, writeFileSync} from 'node:fs';
import {Routes} from 'discord.js';

const roleName = 'pingforliches';
const isId = id => typeof id === 'string' && /^\d{17,20}$/.test(id);
const isEpoch = epoch => typeof epoch === 'string' && /^[a-f0-9]{32}$/.test(epoch);

export async function startRealmLichAlerts({rest, guildId, statePath, readRealms, log}) {
  let state = null;
  try {
    state = JSON.parse(readFileSync(statePath, 'utf8'));
    if (!isEpoch(state?.epoch) || !Array.isArray(state.worlds) || !state.worlds.every(Number.isSafeInteger)) {
      throw new Error(`Invalid Realm Lich alert state: ${statePath}`);
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const {system_channel_id: channelId} = await rest.get(Routes.guild(guildId));
  if (!isId(channelId)) throw new Error(`Guild ${guildId} has no system channel for Realm Lich alerts`);
  const rolesRoute = Routes.guildRoles(guildId);
  const matches = (await rest.get(rolesRoute)).filter(role => role.name === roleName);
  if (matches.length > 1) throw new Error(`Guild ${guildId} has multiple ${roleName} roles`);
  let [role] = matches;
  if (!role) role = await rest.post(rolesRoute, {body: {name: roleName, mentionable: true, permissions: '0'}});
  if (!isId(role.id) || role.managed || role.permissions !== '0') throw new Error(`Invalid or privileged ${roleName} role ${role.id}`);
  const roleId = role.id;
  if (!role.mentionable) await rest.patch(Routes.guildRole(guildId, roleId), {body: {mentionable: true}});
  log('realm_liches_role_ready', {guildId, roleId, channelId});

  let busy = false, dirty = false;
  function save() {
    writeFileSync(`${statePath}.new`, JSON.stringify(state), {mode: 0o600, flush: true});
    renameSync(`${statePath}.new`, statePath);
    dirty = false;
  }
  async function poll() {
    if (busy) return;
    busy = true;
    try {
      if (dirty) save();
      const feed = await readRealms();
      if (!isEpoch(feed?.epoch) || !Array.isArray(feed.realms) || feed.realms.some(realm =>
        !Number.isSafeInteger(realm?.world) || typeof realm.name !== 'string' || !realm.name.trim()
        || !Number.isSafeInteger(realm.liches) || realm.liches < 1)) throw new Error('Malformed Realm Lich alert response');
      const {epoch, realms} = feed;
      // The game server reuses world IDs after restart.
      if (state?.epoch !== epoch) state = {epoch, worlds: []};
      for (const {world, name, liches} of realms) {
        if (state.worlds.includes(world)) continue;
        const quest = liches === 1 ? 'quest' : 'quests';
        const content = `<@&${roleId}> - the ${name} realm is closing soon! ${liches} Lich ${quest} remaining.\n-# Use the /give-ping-for-liches command here in Discord to be added to this role!`;
        // Discord may accept a post before we can persist its receipt.
        const nonce = createHash('sha256').update(`${epoch}:${world}`).digest('hex').slice(0, 24);
        const message = await rest.post(Routes.channelMessages(channelId), {body: {
          content, allowed_mentions: {parse: [], roles: [roleId]}, nonce, enforce_nonce: true,
        }});
        state.worlds.push(world);
        dirty = true;
        log('realm_liches_announced', {epoch, world, name, liches, roleId, channelId, messageId: message.id});
        save();
      }
    } finally { busy = false; }
  }
  async function subscribe(userId) {
    const member = await rest.get(Routes.guildMember(guildId, userId));
    if (member.roles.includes(roleId)) return false;
    await rest.put(Routes.guildMemberRole(guildId, userId, roleId));
    return true;
  }
  return {channelId, poll, subscribe};
}
