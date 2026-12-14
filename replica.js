// The base is the last server snapshot seen by this browser. The budget is the working copy.
const budgetChanges = new EventTarget();

function sameValue(left, right) {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length &&
    keys.every(key => Object.hasOwn(right, key) && sameValue(left[key], right[key]));
}

function budgetValues({operations, limits, goals}) {
  return {operations, limits, goals};
}

function mergeBudgets(base, local, remote) {
  let conflicts = 0;
  function choose(original, working, server) {
    if (sameValue(working, original)) return server;
    if (!sameValue(server, original) && !sameValue(working, server)) conflicts++;
    return working;
  }

  function mergeEntries(original, working, server) {
    const result = new Map();
    for (const key of new Set([...server.keys(), ...working.keys(), ...original.keys()])) {
      const value = choose(original.get(key), working.get(key), server.get(key));
      if (value !== undefined) result.set(key, value);
    }
    return result;
  }

  function mergeRows(original, working, server) {
    const byId = rows => new Map(rows.map(row => [row.id, row]));
    return [...mergeEntries(byId(original), byId(working), byId(server)).values()];
  }

  const limits = Object.fromEntries([...new Set([
    ...Object.keys(base.limits), ...Object.keys(local.limits), ...Object.keys(remote.limits)
  ])].flatMap(month => {
    const entries = limitsByMonth => new Map(Object.entries(limitsByMonth[month] || {}));
    const merged = mergeEntries(entries(base.limits), entries(local.limits), entries(remote.limits));
    return merged.size ? [[month, Object.fromEntries(merged)]] : [];
  }));
  return {
    budget: {
      operations: mergeRows(base.operations, local.operations, remote.operations),
      limits,
      goals: mergeRows(base.goals, local.goals, remote.goals)
    },
    conflicts
  };
}
