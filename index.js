// index.js — több csatorna + archív + strike számláló (persistens)

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const {
  Client,
  GatewayIntentBits,
  Partials,
  PermissionsBitField,
  EmbedBuilder,
  ChannelType,
} = require('discord.js');

// === Több csatorna támogatás ===
const TARGET_CHANNEL_IDS = new Set(
  (process.env.TARGET_CHANNEL_IDS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
);
const ARCHIVE_CHANNEL_ID = process.env.ARCHIVE_CHANNEL_ID || '';

const archiveMap = (() => {
  try { return JSON.parse(process.env.ARCHIVE_MAP || '{}'); }
  catch { return {}; }
})();

console.log('🎯 TARGET_CHANNEL_IDS =', [...TARGET_CHANNEL_IDS].join(', ') || '(nincs megadva)');
console.log('🗄️ ARCHIVE_CHANNEL_ID =', ARCHIVE_CHANNEL_ID || '(nincs megadva)');
if (Object.keys(archiveMap).length) console.log('🧭 ARCHIVE_MAP =', archiveMap);

// === Strike storage (persistens JSON) ===
const STRIKE_FILE = path.join(__dirname, 'strikes.json');

function loadStrikes() {
  try {
    if (!fs.existsSync(STRIKE_FILE)) return {};
    const raw = fs.readFileSync(STRIKE_FILE, 'utf8');
    return JSON.parse(raw);
  } catch {
    return {};
  }
}
function saveStrikes(data) {
  try {
    fs.writeFileSync(STRIKE_FILE, JSON.stringify(data, null, 2), 'utf8');
  } catch (e) {
    console.log('⚠️ Nem tudom menteni a strikes.json-t:', e?.message || e);
  }
}
const strikes = loadStrikes(); // { [guildId]: { [userId]: number } }

function addStrike(guildId, userId) {
  if (!strikes[guildId]) strikes[guildId] = {};
  const current = strikes[guildId][userId] || 0;
  const next = current + 1;
  strikes[guildId][userId] = next;
  saveStrikes(strikes);
  return next;
}
function getStrike(guildId, userId) {
  return strikes[guildId]?.[userId] || 0;
}

// Tiltott domainek
const BLOCKED_DOMAINS = [
  'steampowered.com',
  'store.steampowered.com',
  'steamcommunity.com',
  'steam.com',
  'humblebundle.com',
  'allkeyshop.com',
  'cdkeys.com',
  'gameseal.com',
  'g2a.com',
  'k4g.com',
  'hrkgame.com',
  'kinguin.net',
  'instant-gaming.com',
  'eneba.com',
  'gamivo.com',
  'greenmangaming.com',
];

function containsBlockedDomain(content) {
  const text = (content || '').toLowerCase();
  if (!text) return false;

  if (BLOCKED_DOMAINS.some(d => text.includes(d))) return true;

  const urlRegex = /(https?:\/\/[^\s]+)/gi;
  const urls = text.match(urlRegex) || [];
  for (const raw of urls) {
    try {
      const u = new URL(raw);
      const host = u.hostname.toLowerCase().replace(/^www\./, '');
      for (const d of BLOCKED_DOMAINS) {
        const dom = d.replace(/^www\./, '');
        if (host === dom || host.endsWith('.' + dom)) return true;
      }
    } catch { /* ignore invalid URL */ }
  }
  return false;
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.Channel],
});

client.once('ready', () => {
  console.log(`✅ Logged in as ${client.user.tag}`);
});

// --- egyszerű parancs: !strikes [@mention|userId] ---
client.on('messageCreate', async (message) => {
  try {
    if (message.author.bot) return;
    if (!message.guild) return;

    // parancs feldolgozás
    if (message.content?.trim().toLowerCase().startsWith('!strikes')) {
      const parts = message.content.trim().split(/\s+/);
      let targetUser = message.mentions.users.first() || null;

      if (!targetUser && parts[1]) {
        const id = parts[1].replace(/[<@!>]/g, '');
        try { targetUser = await client.users.fetch(id); } catch {}
      }
      if (!targetUser) targetUser = message.author;

      const count = getStrike(message.guild.id, targetUser.id);
      await message.reply(`📊 **${targetUser.tag}** eddigi megrovásai: **${count}**`);
      return;
    }

    // moderációs logika itt kezdődik
    const channel = message.channel;
    const parentId = channel.isThread?.() ? channel.parentId : channel.id;

    // csak a megadott csatornák (és threadjeik)
    const inTarget = TARGET_CHANNEL_IDS.has(parentId);
    if (!inTarget) return;

    if (!containsBlockedDomain(message.content)) return;

    // jogok az aktuális csatornában
    const me = await message.guild.members.fetchMe();
    const permsHere = channel.permissionsFor(me);
    const canManageHere = permsHere?.has(PermissionsBitField.Flags.ManageMessages);
    const canSendHere = permsHere?.has(PermissionsBitField.Flags.SendMessages);

    if (!canManageHere) {
      console.log('⚠️ Nincs Manage Messages jog a tiltott csatornában.');
      return;
    }

    // STRIKE növelése
    const newCount = addStrike(message.guild.id, message.author.id);

    // válaszd ki az archív csatornát: per-csatorna map -> globális fallback
    const archiveId = archiveMap[parentId] || ARCHIVE_CHANNEL_ID;
    if (!archiveId) {
      console.log('⚠️ Nincs beállítva ARCHIVE_CHANNEL_ID vagy ARCHIVE_MAP a csatornához.');
      return;
    }

    const archiveChannel = await message.guild.channels.fetch(archiveId).catch(() => null);
    if (!archiveChannel) {
      console.log('⚠️ Nem találom az archív csatornát:', archiveId);
      return;
    }

    const permsArchive = archiveChannel.permissionsFor(me);

    // embed az archívhoz (strike számmal)
    const attachmentUrls = message.attachments?.map(a => a.url) || [];
    const embed = new EmbedBuilder()
      .setTitle('🚫 Tiltott link áthelyezve')
      .addFields(
        { name: 'Feladó', value: `${message.author} (${message.author.tag})`, inline: false },
        { name: 'Eredeti csatorna', value: `${channel} (${channel.id})`, inline: false },
        { name: 'Megrovások (strikes)', value: `${newCount}`, inline: true },
        { name: 'Tartalom', value: message.content?.slice(0, 2000) || '_<nincs szöveg>_' },
      )
      .setTimestamp(new Date(message.createdTimestamp));

    if (attachmentUrls.length) {
      embed.addFields({ name: 'Csatolmányok', value: attachmentUrls.join('\n') });
    }

    // küldés az archív csatornába (Forum vs. Text)
    let archivedUrl = null;

    if (archiveChannel.type === ChannelType.GuildForum) {
      const canCreateThread = permsArchive?.has(PermissionsBitField.Flags.CreatePublicThreads);
      if (!canCreateThread) {
        console.log('⚠️ Nincs Create Public Threads jog a Forum archív csatornában.');
        return;
      }
      const threadName = `Tiltott link – ${message.author.tag} – ${new Date().toLocaleString('hu-HU')}`;
      const thread = await archiveChannel.threads.create({
        name: threadName,
        message: { embeds: [embed] },
      });
      archivedUrl = thread.url;
    } else {
      const canSendArchive = permsArchive?.has(PermissionsBitField.Flags.SendMessages);
      const canEmbedArchive = permsArchive?.has(PermissionsBitField.Flags.EmbedLinks);
      if (!canSendArchive) {
        console.log('⚠️ Nincs Send Messages jog az archív csatornában.');
        return;
      }
      if (!canEmbedArchive) {
        console.log('⚠️ Nincs Embed Links jog az archív csatornában.');
        return;
      }
      const archivedMsg = await archiveChannel.send({ embeds: [embed] });
      archivedUrl = archivedMsg.url;
    }

    // eredeti törlése
    await message.delete().catch(err => {
      console.log('❌ Törlés hiba:', err?.message || err);
    });

    // jelzés az eredeti csatornában (permanens, strike számmal)
    if (canSendHere) {
      await channel.send({
        content: `⚠️ ${message.author}, **ebben a csatornában tiltott** a Steam / Humble / AllKeyShop link.\n` +
                 `Áthelyezve ide: ${archivedUrl}\n` +
                 `📊 **Megrovásaid száma:** ${newCount}`,
      });
    }

    console.log(`🧹 Törölve és archiválva: ${message.author.tag} | strikes=${newCount}`);

  } catch (err) {
    console.error('Moderation error:', err);
  }
});

client.login(process.env.DISCORD_TOKEN);
