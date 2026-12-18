// Covenant™ Watchbot: started every 5 minutes by cron-job.org through GitHub (.github/workflows/watch.yml).
// Exodus keeps one pinned status message in #royalnode-live-log (SERVER_LOG_NAME) and edits it every 30 seconds
// while the bots run. If that message hasn't been edited for
// STALE_MINUTES, the main bots are down: give the emergency role to everyone with the moderator role and post
// one alert. The main bot removes the role again once it is back. Needs only Manage Roles + View Channels,
// plus Read Message History in the server log channel and Send Messages in the alert channel.
//
// Live log: in the channel named LIVE_LOG_NAME the Watchbot keeps one pinned status message that it edits on every
// check (so a stale "Last check" means the Watchbot itself has stopped), and posts a new message only when something
// changes: bots down, bots back, a check failing or working again, or a long gap between checks. The previous state
// is kept in that message's title link, so the Watchbot needs no storage. Needs View, Send, Embed Links, Read
// Message History and Pin Messages there.
//
// Settings come from two repository secrets, so nothing about the server is in this public repo:
//   WATCHBOT_TOKEN   the bot token
//   WATCHBOT_CONFIG  JSON: guildId, alertChannelId, moderatorRoleId, emergencyRoleId, statusBotId (Exodus),
//                    optional: adminLogChannelId ("bots down" notice), modLogChannelIds (array: "emergency moderation started"),
//                    liveLogChannelId / serverLogChannelId (otherwise the channels named LIVE_LOG_NAME / SERVER_LOG_NAME);
//                    statusChannelId (the old #bot-status) is no longer used
// Logs say only what happened, never names or IDs (the run logs of a public repo are public).

const STALE_MINUTES = 5;
const GAP_MINUTES = 15; // a longer wait between two checks is reported in the live log
const LIVE_LOG_NAME = 'watchbot-live-log';
const SERVER_LOG_NAME = 'royalnode-live-log';
const STATE_URL = 'https://github.com/Dany-obscure-tech/covenant-watchbot#';
const API = 'https://discord.com/api/v10';
const COLORS = { online: 0x2ECC71, offline: 0xE74C3C, error: 0xE67E22, brand: 0xC9A227 };

const token = process.env.WATCHBOT_TOKEN;
const config = JSON.parse(process.env.WATCHBOT_CONFIG || '{}');
for (const key of ['guildId', 'alertChannelId', 'moderatorRoleId', 'emergencyRoleId', 'statusBotId']) {
  if (!config[key]) throw new Error(`WATCHBOT_CONFIG is missing ${key}`);
}
if (!token) throw new Error('WATCHBOT_TOKEN is not set');

async function api(method, path, body, reason) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(API + path, {
      method,
      headers: {
        Authorization: `Bot ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'DiscordBot (watchbot, 1.0)',
        ...(reason ? { 'X-Audit-Log-Reason': encodeURIComponent(reason) } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 429) {
      const wait = Number((await res.json().catch(() => ({}))).retry_after ?? 1);
      await new Promise((r) => setTimeout(r, Math.ceil(wait * 1000) + 100));
      continue;
    }
    if (!res.ok) {
      const err = new Error(`${method} ${path.replace(/\d{15,}/g, ':id')} failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }
    return res.status === 204 ? null : res.json();
  }
  throw new Error(`${method} rate limited too long`);
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const unix = (ms) => Math.floor(ms / 1000);

// Posts a message; a missing channel or permission must not stop the rest.
async function post(channelId, payload) {
  try {
    return await api('POST', `/channels/${channelId}/messages`, { allowed_mentions: { parse: [] }, ...payload });
  } catch (err) {
    console.log(`Could not post a message: ${err.message}`);
    return null;
  }
}

// The check itself. Returns what it found for the live log.
let statusChannelId = null; // #royalnode-live-log, found in check()

async function check() {
  // When Exodus last edited its pinned status message in #royalnode-live-log.
  statusChannelId = await channelId(config.serverLogChannelId, SERVER_LOG_NAME);
  if (!statusChannelId) {
    console.log('Server log channel not found: nothing to compare, doing nothing.');
    return { state: 'unknown' };
  }
  // Exodus pins only its status message there. (Without the Message Content intent other bots' embeds arrive
  // empty, so the author is all the Watchbot can match on.)
  const status = (await pinnedMessages(statusChannelId)).find((m) => m.author?.id === config.statusBotId);
  if (!status) {
    console.log('No status message found yet: nothing to compare, doing nothing.');
    return { state: 'unknown' };
  }
  const last = Date.parse(status.edited_timestamp ?? status.timestamp);
  const minutes = Math.max(1, Math.round((Date.now() - last) / 60000));
  if (Date.now() - last < STALE_MINUTES * 60000) {
    console.log(`Bots online (status updated ${minutes} min ago).`);
    return { state: 'online', last };
  }
  console.log(`Bots offline: status not updated for ${minutes} min. Checking moderators.`);

  // Everyone with the moderator role who doesn't have the emergency role yet.
  const waiting = [];
  let holders = 0;
  let after = '0';
  for (;;) {
    const page = await api('GET', `/guilds/${config.guildId}/members?limit=1000&after=${after}`);
    for (const m of page) {
      if (m.user?.bot || !m.roles.includes(config.moderatorRoleId)) continue;
      if (m.roles.includes(config.emergencyRoleId)) holders += 1;
      else waiting.push(m.user.id);
    }
    if (page.length < 1000) break;
    after = page[page.length - 1].user.id;
  }
  const result = { state: 'offline', last, minutes, given: 0, holders };
  if (!waiting.length) {
    console.log('Every moderator already has the emergency role.');
    return result;
  }

  const given = [];
  for (const id of waiting) {
    try {
      await api('PUT', `/guilds/${config.guildId}/members/${id}/roles/${config.emergencyRoleId}`, null,
        `Emergency moderation · the bots have been offline for ${minutes} minutes`);
      given.push(id);
    } catch (err) {
      console.log(`Could not give the role to one moderator: ${err.message}`);
    }
  }
  console.log(`Emergency role given to ${given.length} moderator(s).`);
  result.given = given.length;
  result.holders += given.length;
  if (!given.length) {
    result.failedToGive = waiting.length;
    return result;
  }

  if (await post(config.alertChannelId, {
    content: given.map((id) => `<@${id}>`).join(' '),
    allowed_mentions: { users: given },
    embeds: [{
      color: COLORS.brand,
      title: '🔴 Bots offline: emergency moderation is on',
      description: [
        `The bots have not answered for **${minutes} minutes**, so you now have <@&${config.emergencyRoleId}>.`,
        '',
        'Until they are back, use **Discord\'s own tools**: right-click a member → **Timeout**, **Kick** or **Ban**, '
          + 'and delete messages from the message menu.',
        '• There are no Exodus cases or DMs, so write the reason in Discord\'s reason box.',
        '• Use it only for real problems: there is no safety limit while the bots are down.',
        '• The role is removed automatically when the bots come back.',
      ].join('\n'),
      timestamp: new Date().toISOString(),
    }],
  })) console.log('Alert posted.');

  // Log it like the main bots log their own events.
  const seen = unix(last);
  if (config.adminLogChannelId && await post(config.adminLogChannelId, {
    embeds: [{
      color: 0xED4245,
      title: '🔴 Bots down',
      description: 'Exodus stopped updating its status message in <#' + statusChannelId + '>, so the bots are offline. '
        + `Covenant™ Watchbot gave <@&${config.emergencyRoleId}> to ${plural(given.length, 'moderator')}.`,
      fields: [
        { name: 'Went down', value: `about <t:${seen}:f> (<t:${seen}:R>)`, inline: true },
        { name: 'Offline for', value: `at least ${plural(minutes, 'minute')}`, inline: true },
      ],
      timestamp: new Date().toISOString(),
    }],
  })) console.log('Admin log posted.');
  let logged = 0;
  for (const channelId of config.modLogChannelIds ?? []) {
    if (await post(channelId, {
      embeds: [{
        color: COLORS.brand,
        title: '🔴 Emergency moderation started',
        description: `The bots have been offline for ${plural(minutes, 'minute')}, so Covenant™ Watchbot gave `
          + `<@&${config.emergencyRoleId}> to ${given.map((id) => `<@${id}>`).join(', ')}.\n`
          + 'Until the bots are back, kicks, bans and timeouts use Discord\'s own tools: they have no Exodus case, '
          + 'and Discord\'s audit log (Server Settings → Audit Log) lists them.',
        timestamp: new Date().toISOString(),
      }],
    })) logged += 1;
  }
  if (logged) console.log(`Moderator log entries posted: ${logged}.`);
  return result;
}

// ---- Live log ----

let channelList = null;
// A text channel by its configured ID, or else by name.
async function channelId(configured, name) {
  if (configured) return configured;
  channelList ??= await api('GET', `/guilds/${config.guildId}/channels`);
  return channelList.find((c) => c.type === 0 && c.name === name)?.id ?? null;
}

function liveLogChannel() {
  return channelId(config.liveLogChannelId, LIVE_LOG_NAME);
}

// A channel's pinned messages (Discord's newer pins list first, then the older one).
async function pinnedMessages(channelId) {
  try {
    return (await api('GET', `/channels/${channelId}/messages/pins?limit=50`)).items.map((i) => i.message);
  } catch {
    return api('GET', `/channels/${channelId}/pins`);
  }
}

// The Watchbot's own pinned status message.
async function findStatusMessage(channelId, meId) {
  const pinned = await pinnedMessages(channelId);
  return pinned.find((m) => m.author?.id === meId && m.embeds?.[0]?.url?.startsWith(STATE_URL)) ?? null;
}

async function pin(channelId, messageId) {
  try {
    await api('PUT', `/channels/${channelId}/messages/pins/${messageId}`);
  } catch {
    await api('PUT', `/channels/${channelId}/pins/${messageId}`);
  }
}

function readState(message) {
  if (!message) return null;
  const params = new URLSearchParams(message.embeds[0].url.slice(STATE_URL.length));
  return {
    state: params.get('state'),
    bots: params.get('bots') || null, // online / offline / unknown, kept through failed checks
    since: Number(params.get('since')) || null,
    checked: Number(params.get('checked')) || null,
    error: params.get('error') ?? '',
  };
}

function statusEmbed(result, state, now) {
  const runUrl = process.env.GITHUB_RUN_ID
    ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : null;
  const run = runUrl ? ` · [run #${process.env.GITHUB_RUN_NUMBER}](${runUrl})` : '';
  let bots;
  let role;
  if (state.state === 'online') {
    bots = `🟢 **Online** · Exodus updated its status <t:${unix(result.last)}:R>`;
    role = 'Not in use (Exodus removes it while the bots run)';
  } else if (state.state === 'offline') {
    bots = `🔴 **Offline** since about <t:${unix(state.since)}:f> (<t:${unix(state.since)}:R>)`;
    role = result.failedToGive
      ? `⚠️ Could not give it to ${plural(result.failedToGive, 'moderator')} (check the Watchbot's role)`
      : `${plural(result.holders, 'moderator')} ${result.holders === 1 ? 'has' : 'have'} it`
        + (result.given ? ` (${result.given} given on this check)` : '');
  } else if (state.state === 'error') {
    bots = `⚠️ **Could not check:** ${state.error || 'unknown error'}`;
    role = 'Unchanged';
  } else {
    bots = '❓ No status message from Exodus yet';
    role = 'Not in use';
  }
  return {
    color: COLORS[state.state] ?? COLORS.brand,
    title: '👁️ Covenant™ Watchbot',
    url: STATE_URL + new URLSearchParams({
      state: state.state, bots: state.bots ?? '', since: String(state.since ?? ''), checked: String(now), ...(state.error ? { error: state.error } : {}),
    }),
    description: `Checks every 5 minutes whether Exodus still updates its status in ${statusChannelId ? `<#${statusChannelId}>` : `#${SERVER_LOG_NAME}`} `
      + `(cron-job.org starts it on GitHub). After ${STALE_MINUTES} minutes without an update, Moderators get `
      + `<@&${config.emergencyRoleId}>.\nThis message changes on every check: **if "Last check" is more than `
      + `${GAP_MINUTES} minutes old, the Watchbot itself has stopped.**`,
    fields: [
      { name: 'Last check', value: `<t:${unix(now)}:f> (<t:${unix(now)}:R>)${run}` },
      { name: 'Bots', value: bots },
      { name: 'Emergency Moderator', value: role },
    ],
  };
}

function event(color, title, description) {
  return { embeds: [{ color, title, description, timestamp: new Date().toISOString() }] };
}

async function liveLog(result) {
  const channelId = await liveLogChannel();
  if (!channelId) {
    console.log('Live log: no channel found, skipped.');
    return;
  }
  const me = await api('GET', '/users/@me');
  const message = await findStatusMessage(channelId, me.id);
  const prev = readState(message);
  const now = Date.now();

  // The state to keep. A failed check keeps the bots' last known state and "since".
  const prevBots = prev?.bots ?? null;
  const state = { state: result.state, bots: result.state, since: null, error: '' };
  if (result.state === 'offline') state.since = prevBots === 'offline' && prev.since ? prev.since : result.last;
  if (result.state === 'error') {
    state.bots = prevBots;
    state.since = prev?.since ?? null;
    state.error = result.error.slice(0, 150);
  }

  const events = [];
  if (prev?.checked && now - prev.checked > GAP_MINUTES * 60000) {
    events.push(event(COLORS.error, '⚠️ Checks were late',
      `No check ran for ${plural(Math.round((now - prev.checked) / 60000), 'minute')} before this one `
        + `(last one <t:${unix(prev.checked)}:f>). cron-job.org or GitHub was late or down; checks run again now.`));
  }
  if (result.state === 'error' && (prev?.state !== 'error' || prev.error !== state.error)) {
    events.push(event(COLORS.error, '⚠️ Check failed', `The Watchbot could not finish its check:\n\`${state.error}\`\n`
      + 'It tries again in 5 minutes.'));
  }
  if (result.state !== 'error' && prev?.state === 'error') {
    events.push(event(COLORS.online, '✅ Checks work again', 'The last check finished normally.'));
  }
  if (result.state === 'offline' && prevBots !== 'offline') {
    events.push(event(COLORS.offline, '🔴 Bots down',
      `Exodus has not updated its status since about <t:${unix(state.since)}:f> (${plural(result.minutes, 'minute')}). `
        + (result.given ? `Gave <@&${config.emergencyRoleId}> to ${plural(result.given, 'moderator')}.`
          : result.failedToGive ? `⚠️ Could not give <@&${config.emergencyRoleId}> to any moderator.`
            : `Every moderator already has <@&${config.emergencyRoleId}>.`)));
  }
  if (result.state === 'online' && prevBots === 'offline') {
    events.push(event(COLORS.online, '🟢 Bots back online',
      `Exodus updates its status again (down since about <t:${unix(prev.since)}:f>). `
        + `It removes <@&${config.emergencyRoleId}> from everyone by itself.`));
  }
  for (const payload of events) await post(channelId, payload);

  const embed = statusEmbed(result, state, now);
  if (message) {
    await api('PATCH', `/channels/${channelId}/messages/${message.id}`, { embeds: [embed] });
  } else {
    const created = await api('POST', `/channels/${channelId}/messages`, { embeds: [embed], allowed_mentions: { parse: [] } });
    await pin(channelId, created.id).catch((err) => console.log(`Live log: could not pin the status message: ${err.message}`));
  }
  console.log(`Live log updated${events.length ? ` (${`${events.length} new ${events.length === 1 ? 'entry' : 'entries'}`})` : ''}.`);
}

let result;
try {
  result = await check();
} catch (err) {
  console.log(`Check failed: ${err.message}`);
  result = { state: 'error', error: err.message };
}
try {
  await liveLog(result);
} catch (err) {
  console.log(`Live log failed: ${err.message}`);
}
if (result.state === 'error' || result.failedToGive) process.exit(1);
