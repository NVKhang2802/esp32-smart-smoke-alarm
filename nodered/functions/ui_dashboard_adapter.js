// Ports 1 and 2 each feed a gauge AND the chart: null means no new sample.
const p = msg.payload || {};
const colors = {
  UNKNOWN:'#7f8c8d', SAFE:'#00b500', WARNING:'#e67e22', ALARM:'#ca3838',
  COOLDOWN:'#2980b9', FAULT:'#8e44ad', OFFLINE:'#7f8c8d'
};
const candidate = p.fsmState ?? p.state;
const state = typeof candidate === 'string' && Object.prototype.hasOwnProperty.call(colors,candidate) ? candidate : 'UNKNOWN';
const reading = (valid,value,topic) =>
  state !== 'OFFLINE' && valid === true && Number.isFinite(value) ? {payload:value,topic} : null;
const smoke = reading(p.mq2Valid,p.ppm,'Nồng độ Khói (PPM)');
const temp = reading(p.dhtValid,p.temp,'Nhiệt độ (°C)');
const hum = reading(p.dhtValid,p.hum,'Độ ẩm (%)');

// A gauge can retain the last value when it receives no message. The existing
// FSM text widget renders payload; label unavailable readings there, not as zeros.
const missing = [];
if (!smoke) missing.push('PPM');
if (!temp) missing.push('°C');
if (!hum) missing.push('%');
const label = state === 'OFFLINE' && p.smokeLatched === true ? 'OFFLINE · ALARM chốt' : state;
const text = missing.length ? label + ' · ' + missing.join(', ') + ': N/A (không có số đo hiện tại)' : label;
return [smoke,temp,hum,{payload:text,fsmState:state,color:colors[state]},{payload:p}];
