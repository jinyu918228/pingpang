// One exercise has one virtual submitter, a separate reviewer and one event.
// Its decisions live only in this instance. The server alone decodes images.
module.exports = function createQueue(mobileNumber) {
  const entries = [];
  const current = new Map();

  function eligible(kind, value) {
    if (typeof value !== 'string') return false;
    if (kind === 'nickname') {
      // A shared global regexp must not skip a repeated submission.
      return value.length > 0 && value.length <= 30 && !new RegExp(mobileNumber).test(value);
    }
    if (kind !== 'avatar' && kind !== 'poster') return false;
    if (value.length > (kind === 'poster' ? 30000 : 84000)) return false;
    const jpg = 'data:image/jpeg;base64,';
    const prefix = kind === 'avatar' && !value.startsWith(jpg) ? 'data:image/png;base64,' : jpg;
    return value.startsWith(prefix) && /^[A-Za-z0-9+/]+={0,2}$/.test(value.slice(prefix.length));
  }

  function submit(kind, value) {
    if (kind === 'nickname' && typeof value === 'string') value = value.trim();
    if (!eligible(kind, value)) return { status: 'blocked' };
    const previous = entries.find(item => item.kind === kind && item.value === value);
    if (!previous) {
      if (entries.filter(item => !item.decision).length >= 10) return { status: 'blocked' };
      const id = entries.length + 1;
      entries.push({ id, kind, value, decision: null });
      return { status: 'pending', id };
    }
    if (!previous.decision) return { status: 'pending', id: previous.id };
    if (previous.decision === 'deny') return { status: 'denied' };
    current.set(kind, value);
    return { status: 'saved' };
  }

  function review(id, decision) {
    if (decision !== 'allow' && decision !== 'deny') return false;
    const item = entries.find(entry => entry.id === id);
    if (!item || item.decision) return false;
    item.decision = decision;
    return true;
  }

  function pending() {
    return entries.filter(item => !item.decision).map(({ id, kind, value }) => ({ id, kind, value }));
  }

  return { submit, review, pending, saved: kind => current.get(kind) || null };
};
