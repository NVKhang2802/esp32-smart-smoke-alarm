// Only an individual, sanitized notification goes to the dashboard/transport.
const p = msg.payload;
if (!p || typeof p.deviceId !== 'string' || !/^[A-Za-z0-9._:-]{1,48}$/.test(p.deviceId) ||
    typeof p.text !== 'string') return [null, null];
const clean = p.text.replace(/[\u0000-\u001f\u007f<>]/g, ' ').trim().slice(0, 240);
if (!clean || /(?:secret[_ -]?token|session[_ -]?key|authorization|bearer\s|api\.telegram\.org\/bot)/i.test(clean)) return [null, null];
const text = '[' + p.deviceId + '] ' + clean;
const token = env.get('TELEGRAM_TOKEN');
const chat = env.get('TELEGRAM_CHAT_ID');
if (typeof token === 'string' && token && text.includes(token)) return [null, null];
const dashboard = { payload: text, alertSummary: text };
if (!token || !chat) return [null, dashboard];
return [
  { method: 'POST', url: 'https://api.telegram.org/bot' + token + '/sendMessage',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ chat_id: chat, text }) },
  dashboard
];
