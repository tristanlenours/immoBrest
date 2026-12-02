#!/usr/bin/env node
/**
 * Publie un message ou un fichier résumé sur Slack #immobrest
 * via SLACK_BOT_TOKEN + SLACK_CHANNEL_IMMOBREST (défaut C0CP2C2N2G4)
 * ou via SLACK_WEBHOOK_URL_IMMOBREST dans .env.
 *
 * Par défaut (--dry-run), affiche les messages sans rien envoyer.
 * Utiliser --execute pour publier réellement sur Slack.
 *
 * Exemples :
 *   node --env-file=.env scripts/notify_slack.js --execute --message "⚠️ Veille ImmoBrest : échec"
 *   node --env-file=.env scripts/notify_slack.js --execute --file path/to/slack.md
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_CHANNEL_ID = 'C0CP2C2N2G4';
const MAX_CHARS = 3800;

function loadDotenvFallback() {
  if (process.env.SLACK_BOT_TOKEN || process.env.SLACK_WEBHOOK_URL_IMMOBREST) return;
  const candidates = [
    path.resolve(__dirname, '..', '.env'),
    path.resolve('C:/secondbrain/perso/.env')
  ];
  for (const envPath of candidates) {
    if (!fs.existsSync(envPath)) continue;
    const raw = fs.readFileSync(envPath, 'utf8').replace(/^\uFEFF/, '');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue;
      const idx = trimmed.indexOf('=');
      const key = trimmed.slice(0, idx).trim();
      const val = trimmed.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '');
      if (!process.env[key]) process.env[key] = val;
    }
    if (process.env.SLACK_BOT_TOKEN || process.env.SLACK_WEBHOOK_URL_IMMOBREST) return;
  }
}

function splitSections(text, maxChars = MAX_CHARS) {
  const clean = text.trim();
  if (clean.length <= maxChars) return [clean];

  const sections = clean.split(/\n\n+/);
  const chunks = [];
  let current = '';

  for (const section of sections) {
    const candidate = current ? `${current}\n\n${section}` : section;
    if (candidate.length <= maxChars) {
      current = candidate;
      continue;
    }
    if (current) {
      chunks.push(current);
      current = '';
    }
    if (section.length <= maxChars) {
      current = section;
      continue;
    }
    for (const line of section.split('\n')) {
      const lineCandidate = current ? `${current}\n${line}` : line;
      if (lineCandidate.length <= maxChars) {
        current = lineCandidate;
      } else {
        if (current) chunks.push(current);
        current = line.slice(0, maxChars);
      }
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

async function postBotMessage(token, channel, text) {
  const res = await fetch('https://slack.com/api/chat.postMessage', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({
      channel,
      text,
      unfurl_links: false,
      unfurl_media: false
    })
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    throw new Error(`Erreur API Slack (${res.status}) : ${data.error || JSON.stringify(data)}`);
  }
}

async function postWebhook(webhookUrl, text) {
  const res = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ text })
  });
  const body = await res.text();
  if (!res.ok || body !== 'ok') {
    throw new Error(`Erreur Webhook Slack (${res.status}) : ${body}`);
  }
}

function parseArgs(argv) {
  const opts = { execute: false, message: null, file: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--execute') opts.execute = true;
    else if (arg === '--dry-run') opts.execute = false;
    else if (arg === '--message' && argv[i + 1] !== undefined) opts.message = argv[++i];
    else if (arg.startsWith('--message=')) opts.message = arg.slice('--message='.length);
    else if (arg === '--file' && argv[i + 1] !== undefined) opts.file = argv[++i];
    else if (arg.startsWith('--file=')) opts.file = arg.slice('--file='.length);
    else if (arg === '--help' || arg === '-h') opts.help = true;
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('Usage: node --env-file=.env scripts/notify_slack.js [--dry-run|--execute] (--message "..." | --file <path>)');
    return;
  }

  loadDotenvFallback();

  let content = '';
  if (opts.message !== null) {
    content = opts.message.trim();
  } else if (opts.file) {
    if (!fs.existsSync(opts.file)) {
      console.error(`Erreur : fichier introuvable : ${opts.file}`);
      process.exit(1);
    }
    content = fs.readFileSync(opts.file, 'utf8').replace(/^\uFEFF/, '').trim();
  } else {
    console.error('Erreur : préciser --message "..." ou --file <chemin>.');
    process.exit(1);
  }

  if (!content) {
    console.error('Erreur : contenu vide, rien à publier.');
    process.exit(1);
  }

  const chunks = splitSections(content, MAX_CHARS);

  if (!opts.execute) {
    console.log(`[DRY-RUN] ${chunks.length} message(s) prêt(s) pour #immobrest :`);
    chunks.forEach((chunk, idx) => {
      console.log(`\n--- Message ${idx + 1}/${chunks.length} (${chunk.length} car.) ---`);
      console.log(chunk);
    });
    return;
  }

  const botToken = (process.env.SLACK_BOT_TOKEN || '').trim();
  const channelId = (process.env.SLACK_CHANNEL_IMMOBREST || DEFAULT_CHANNEL_ID).trim() || DEFAULT_CHANNEL_ID;
  const webhookUrl = (process.env.SLACK_WEBHOOK_URL_IMMOBREST || '').trim();

  if (!botToken && !webhookUrl) {
    console.error('Erreur : SLACK_BOT_TOKEN (ou SLACK_WEBHOOK_URL_IMMOBREST) manquant dans .env.');
    process.exit(1);
  }

  for (let i = 0; i < chunks.length; i++) {
    if (botToken) {
      await postBotMessage(botToken, channelId, chunks[i]);
    } else {
      await postWebhook(webhookUrl, chunks[i]);
    }
    console.log(`Message ${i + 1}/${chunks.length} envoyé sur Slack #immobrest (${chunks[i].length} car.).`);
  }
}

main().catch(err => {
  console.error(err.message);
  process.exit(1);
});
