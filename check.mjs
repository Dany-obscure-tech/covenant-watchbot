// Covenant™ Watchbot: run by GitHub every 5 minutes (.github/workflows/watch.yml).
// A main bot edits one status message every 30 seconds while it runs. If that message hasn't been edited for
// STALE_MINUTES, the main bots are down: give the emergency role to everyone with the moderator role and post
// one alert. The main bot removes the role again once it is back. Needs only Manage Roles + View Channels,
// plus Read Message History in the status channel and Send Messages in the alert channel.
//
// Settings come from two repository secrets, so nothing about the server is in this public repo:
//   WATCHBOT_TOKEN   the bot token
//   WATCHBOT_CONFIG  JSON: guildId, statusChannelId, alertChannelId, moderatorRoleId, emergencyRoleId, statusBotId,
//                    optional: adminLogChannelId ("bots down" notice), modLogChannelIds (array: "emergency moderation started")
// Logs say only what happened, never names or IDs (the run logs of a public repo are public).

const STALE_MINUTES = 1; // test value (Dec 18 2026); normal: 10
const API = 'https://discord.com/api/v10';
const token = process.env.WATCHBOT_TOKEN;
const config = JSON.parse(process.env.WATCHBOT_CONFIG || '{}');
for (const key of ['guildId', 'statusChannelId', 'alertChannelId', 'moderatorRoleId', 'emergencyRoleId', 'statusBotId']) {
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
    if (!res.ok) throw new Error(`${method} ${path.replace(/\d{15,}/g, ':id')} failed: ${res.status} ${await res.text()}`);
    return res.status === 204 ? null : res.json();
  }
  throw new Error(`${method} rate limited too long`);
}

// When the status bot last edited (or posted) its message in the status channel.
const messages = await api('GET', `/channels/${config.statusChannelId}/messages?limit=20`);
const status = messages.find((m) => m.author?.id === config.statusBotId);
if (!status) {
  console.log('No status message found yet: nothing to compare, doing nothing.');
  process.exit(0);
}
const last = Date.parse(status.edited_timestamp ?? status.timestamp);
const minutes = Math.max(1, Math.round((Date.now() - last) / 60000));
const stale = Date.now() - last >= STALE_MINUTES * 60000;
if (!stale) {
  console.log(`Bots online (status updated ${minutes} min ago).`);
  process.exit(0);
}
console.log(`Bots offline: status not updated for ${minutes} min. Checking moderators.`);

// Everyone with the moderator role who doesn't have the emergency role yet.
const waiting = [];
let after = '0';
for (;;) {
  const page = await api('GET', `/guilds/${config.guildId}/members?limit=1000&after=${after}`);
  for (const m of page) {
    if (!m.user?.bot && m.roles.includes(config.moderatorRoleId) && !m.roles.includes(config.emergencyRoleId)) waiting.push(m.user.id);
  }
  if (page.length < 1000) break;
  after = page[page.length - 1].user.id;
}
if (!waiting.length) {
  console.log('Every moderator already has the emergency role.');
  process.exit(0);
}

const given = [];
for (const id of waiting) {
  try {
    await api('PUT', `/guilds/${config.guildId}/members/${id}/roles/${config.emergencyRoleId}`, null,
      `Emergency moderation · the bots have been offline for ${minutes} minutes`);
    given.push(id);
  } catch (err) {
    console.log(`Could not give the role to one moderator: ${err.message.slice(0, 200)}`);
  }
}
console.log(`Emergency role given to ${given.length} moderator(s).`);
if (!given.length) process.exit(1);

await api('POST', `/channels/${config.alertChannelId}/messages`, {
  content: given.map((id) => `<@${id}>`).join(' '),
  allowed_mentions: { users: given },
  embeds: [{
    color: 0xC9A227,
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
});
console.log('Alert posted.');

// Log it like the main bots log their own events. A missing channel or permission must not stop the rest.
async function post(channelId, embed) {
  try {
    await api('POST', `/channels/${channelId}/messages`, { embeds: [embed], allowed_mentions: { parse: [] } });
    return true;
  } catch (err) {
    console.log(`Could not post a log entry: ${err.message.slice(0, 200)}`);
    return false;
  }
}
const seen = Math.floor(last / 1000);
if (config.adminLogChannelId && await post(config.adminLogChannelId, {
  color: 0xED4245,
  title: '🔴 Bots down',
  description: 'Exodus stopped updating its status message in <#' + config.statusChannelId + '>, so the bots are offline. '
    + `Covenant™ Watchbot gave <@&${config.emergencyRoleId}> to ${given.length} moderator${given.length === 1 ? '' : 's'}.`,
  fields: [
    { name: 'Went down', value: `about <t:${seen}:f> (<t:${seen}:R>)`, inline: true },
    { name: 'Offline for', value: `at least ${minutes} minute${minutes === 1 ? '' : 's'}`, inline: true },
  ],
  timestamp: new Date().toISOString(),
})) console.log('Admin log posted.');
let logged = 0;
for (const channelId of config.modLogChannelIds ?? []) {
  if (await post(channelId, {
    color: 0xC9A227,
    title: '🔴 Emergency moderation started',
    description: `The bots have been offline for ${minutes} minute${minutes === 1 ? '' : 's'}, so Covenant™ Watchbot gave `
      + `<@&${config.emergencyRoleId}> to ${given.map((id) => `<@${id}>`).join(', ')}.\n`
      + 'Until the bots are back, kicks, bans and timeouts use Discord\'s own tools: they have no Exodus case, '
      + 'and Discord\'s audit log (Server Settings → Audit Log) lists them.',
    timestamp: new Date().toISOString(),
  })) logged += 1;
}
if (logged) console.log(`Moderator log entries posted: ${logged}.`);
