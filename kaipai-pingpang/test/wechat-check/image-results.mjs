// The caller must establish trusted delivery before calling acceptEvent.
const appId = 'wxbeb5aa45e6b25ae6';
const samples = ['avatarOk', 'avatarRisk', 'posterOk', 'posterRisk'];
const limit = 30 * 60 * 1000;

export function imageBatch(now = Date.now) {
  const tasks = new Map();
  const samplesByTrace = new Map();
  function status(id) {
    const task = tasks.get(id);
    if (!task) return {state:'idle'};
    if (task.state === 'pending' && now() - task.at >= limit) task.state = 'expired';
    return {state:task.state};
  }
  function begin(id, ack) {
    if (!samples.includes(id) || tasks.has(id)) return false;
    const trace = ack?.trace_id;
    if (ack?.errcode !== 0 || typeof trace !== 'string' || !trace.trim()) {
      tasks.set(id,{state:'error'});
      return false;
    }
    const prior = samplesByTrace.get(trace);
    if (prior) {
      tasks.get(prior).state = 'conflict';
      tasks.set(id,{state:'conflict'});
      return false;
    }
    samplesByTrace.set(trace,id);
    tasks.set(id,{state:'pending',at:now()});
    return true;
  }
  function acceptEvent(event) {
    if (event?.MsgType !== 'event' || event.Event !== 'wxa_media_check' ||
        event.appid !== appId || event.version !== 2) return false;
    const id = samplesByTrace.get(event.trace_id);
    if (!id || ['conflict','expired'].includes(status(id).state)) return false;
    const task = tasks.get(id);
    const suggestion = event.result?.suggest;
    const verdict = event.errcode === 0 && ['pass','risky','review'].includes(suggestion)
      ? suggestion : 'error';
    if (task.state === 'pending') task.state = verdict;
    else if (task.state !== verdict) task.state = 'conflict';
    return true;
  }
  return {begin,acceptEvent,status};
}
