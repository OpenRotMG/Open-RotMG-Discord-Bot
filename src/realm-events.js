import {createHash} from 'node:crypto';
import {readFileSync, renameSync, writeFileSync} from 'node:fs';
import {Routes} from 'discord.js';

const isEpoch = epoch => typeof epoch === 'string' && /^[a-f0-9]{32}$/.test(epoch);
const isName = name => typeof name === 'string' && name.trim() !== '';

export function startRealmEventAlerts({rest, channelId, statePath, readEvents, log}) {
  let state = null;
  try {
    state = JSON.parse(readFileSync(statePath, 'utf8'));
    if (!isEpoch(state?.epoch) || !Array.isArray(state.events) || !state.events.every(isName)) {
      throw new Error(`Invalid Realm event alert state: ${statePath}`);
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!/^\d{17,20}$/.test(channelId ?? '')) throw new Error(`Invalid Realm event alert channel ${channelId}`);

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
      const feed = await readEvents();
      if (!isEpoch(feed?.epoch) || !Array.isArray(feed.events) || feed.events.some(e =>
        !Number.isSafeInteger(e?.id) || !Number.isSafeInteger(e.world) || !isName(e.realm) || !isName(e.event))) {
        throw new Error('Malformed Realm event alert response');
      }
      const {epoch, events} = feed;
      // Entity and world IDs restart with the game server.
      if (state?.epoch !== epoch) state = {epoch, events: []};
      for (const {id, world, realm, event} of events) {
        const key = `${world}:${id}`;
        if (state.events.includes(key)) continue;
        // Discord may accept a post before we can persist its receipt.
        const nonce = createHash('sha256').update(`${epoch}:event:${key}`).digest('hex').slice(0, 24);
        const message = await rest.post(Routes.channelMessages(channelId), {body: {
          content: `**${event}** has appeared in the ${realm} realm!`, allowed_mentions: {parse: []}, nonce, enforce_nonce: true,
        }});
        state.events.push(key);
        dirty = true;
        // index.js log() spreads fields after its own `event` key, so the name needs another key.
        log('realm_event_announced', {epoch, world, id, realm, name: event, channelId, messageId: message.id});
        save();
      }
    } finally { busy = false; }
  }
  return {poll};
}
