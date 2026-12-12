// Outbound UTF-8 limits are firmware budgets, not JavaScript character lengths.
const topic = msg.topic;
const size = s => Buffer.byteLength(s, 'utf8');
if (typeof topic !== 'string' || !topic || /[+#\u0000-\u001f\u007f]/.test(topic) ||
    size(topic) > 72 || typeof msg.payload !== 'string' || size(msg.payload) > 432) {
  node.warn('Dropped invalid command route or wire length');
  return null;
}
return msg;
