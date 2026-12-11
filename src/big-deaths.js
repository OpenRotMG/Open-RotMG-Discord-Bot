import {readFileSync, renameSync, writeFileSync} from 'node:fs';
import {escapeMarkdown, Routes} from 'discord.js';

const BIG_DEATH_MIN_FAME = 400;
const SEEN_CHARACTER_LIMIT = 1000;
const graveNames = ['grave_lv1', 'grave_lv2', 'grave_lv20', ...Array.from({length: 8}, (_, i) => `grave_${i + 1}of8`)];
const integerFields = ['character', 'account', 'level', 'maxed', 'fame', 'hp_lost_last_second', 'died_at'];
const textFields = ['name', 'class', 'killed_by'];

function graveName({maxed, level}) {
  if (maxed > 0) return `grave_${maxed}of8`;
  return level >= 20 ? 'grave_lv20' : level >= 2 ? 'grave_lv2' : 'grave_lv1';
}

export async function startBigDeathAlerts({rest, guildId, channelId, statePath, readDeaths, log, error}) {
  let characters = null;
  try {
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    if (!Array.isArray(state?.characters) || state.characters.length > SEEN_CHARACTER_LIMIT
      || !state.characters.every(Number.isSafeInteger)) throw new Error(`Invalid big-death alert state: ${statePath}`);
    characters = state.characters;
  } catch (err) { if (err.code !== 'ENOENT') throw err; }
  // Emojis can be re-uploaded with new IDs while the bot runs; a stale ID posts as plain text.
  async function resolveGraves() {
    const emojis = await rest.get(Routes.guildEmojis(guildId));
    return new Map(graveNames.map(name => {
      const matches = emojis.filter(emoji => emoji.name === name);
      const [emoji] = matches;
      if (matches.length !== 1 || typeof emoji.id !== 'string' || !/^\d{17,20}$/.test(emoji.id) || emoji.available === false) {
        throw new Error(`Guild ${guildId} must have exactly one available ${name} emoji for big-death announcements`);
      }
      return [name, `${name}:${emoji.id}`];
    }));
  }
  await resolveGraves();
  log('big_death_emojis_ready', {guildId, channelId});

  let busy = false;
  function save(seen) {
    const next = [...seen].slice(-SEEN_CHARACTER_LIMIT);
    writeFileSync(`${statePath}.new`, JSON.stringify({characters: next}), {mode: 0o600, flush: true});
    renameSync(`${statePath}.new`, statePath);
    characters = next;
  }
  async function poll() {
    if (busy) return;
    busy = true;
    try {
      const feed = await readDeaths();
      if (!Array.isArray(feed?.deaths) || feed.deaths.length > 100 || feed.deaths.some(death =>
        !death || !integerFields.every(field => Number.isSafeInteger(death[field]))
        || !textFields.every(field => typeof death[field] === 'string')
        || death.maxed < 0 || death.maxed > 8 || typeof death.cheater !== 'boolean')) throw new Error('Malformed death feed response');
      const {deaths} = feed;
      if (characters === null) {
        save(new Set(deaths.map(death => death.character)));
        log('big_death_baseline', {count: characters.length});
        return;
      }
      const seen = new Set(characters);
      let skipped = 0;
      for (const death of deaths) {
        const {character, name, class: className, maxed, fame, killed_by: killer, hp_lost_last_second: hpLost} = death;
        if (seen.has(character)) continue;
        seen.add(character);
        if (fame < BIG_DEATH_MIN_FAME) {
          skipped++;
          continue;
        }
        const fields = {character, name, fame};
        // Owner: marked cheaters get no death announcement at all.
        if (death.cheater) {
          save(seen);
          log('big_death_skipped_cheater', fields);
          continue;
        }
        const grave = (await resolveGraves()).get(graveName(death));
        const content = `**${escapeMarkdown(name)}** the ${escapeMarkdown(className)} has died to ${escapeMarkdown(killer)}! `
          + `Lost ${hpLost} HP in their last second alive. ${maxed}/8, ${fame} fame.`;
        // Discord cannot confirm an ambiguous send after its nonce expires.
        save(seen);
        try {
          const message = await rest.post(Routes.channelMessages(channelId), {body: {
            content, allowed_mentions: {parse: []}, nonce: `death:${character}`, enforce_nonce: true,
          }});
          log('big_death_announced', {...fields, messageId: message.id});
          try {
            await rest.put(Routes.channelMessageOwnReaction(channelId, message.id, encodeURIComponent(grave)));
          } catch (err) { error('big_death_grave_failed', err, {...fields, messageId: message.id}); }
        } catch (err) { error('big_death_announce_failed', err, fields); }
      }
      if (skipped) {
        save(seen);
        log('big_death_skipped_small', {count: skipped});
      }
    } finally { busy = false; }
  }
  return {poll};
}
