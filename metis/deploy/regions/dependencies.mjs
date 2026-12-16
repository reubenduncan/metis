import assert from "node:assert/strict";

const clusters = ["directory", "shard"];
const groups = [...clusters, "witnesses", "objectStores"];
const name = /^[a-z0-9][a-z0-9-]{0,79}$/;
const unavailable = new Set([0, 500, 502, 503, 504]);

function checkMembers(config) {
  const ids = new Set(), urls = new Set();
  return groups.flatMap(group => {
    assert.ok(Array.isArray(config?.[group]) && config[group].length,
      "Configure direct health endpoints for " + group);
    return config[group].map(input => {
      const {id, region, url} = input ?? {};
      assert.ok(typeof id === "string" && name.test(id) && !ids.has(id), "Give each dependency a distinct name");
      assert.ok(typeof region === "string" && name.test(region), "Configure a region for " + id);
      const endpoint = typeof url === "string" && URL.parse(url);
      const sql = clusters.includes(group);
      assert.ok(endpoint && ["https:", "http:"].includes(endpoint.protocol) && !endpoint.username && !endpoint.password &&
        !endpoint.search && !endpoint.hash && (!sql || endpoint.pathname === "/") && !urls.has(endpoint.href),
      "Configure a distinct HTTP health URL or Patroni origin for " + id);
      ids.add(id);
      urls.add(endpoint.href);
      return {group, id, region, endpoint};
    });
  });
}

export async function dependencyStatuses(urls) {
  return Promise.all(urls.map(async url => {
    const response = await fetch(url, {signal: AbortSignal.timeout(2500), cache: "no-store", redirect: "manual"}).catch(() => null);
    await response?.body?.cancel();
    return response?.status ?? 0;
  }));
}

export function regionalDependencyProbe(config, observe = dependencyStatuses) {
  const members = checkMembers(config);
  const witnessQuorum = Math.floor(config.witnesses.length / 2) + 1;
  const attachmentWriteQuorum = config.attachmentWriteQuorum;
  assert.ok(Number.isSafeInteger(attachmentWriteQuorum) && attachmentWriteQuorum > config.objectStores.length / 2 &&
    attachmentWriteQuorum <= config.objectStores.length, "Set the required majority of attachment copies");
  const evidence = {witnessQuorum, attachmentWriteQuorum};
  let primary;

  async function sample(stage) {
    const report = evidence[stage] = Object.fromEntries(groups.map(group => [group, []]));
    const checks = [];
    for (const {group, id, region, endpoint} of members) {
      const sql = clusters.includes(group);
      const member = {id, region};
      report[group].push(member);
      checks.push({member, field: "health", url: sql ? new URL("/health", endpoint).href : endpoint.href});
      if (sql) {
        checks.push({member, field: "primary", url: new URL("/primary", endpoint).href});
        if (stage === "restored" && region === primary) {
          checks.push({member, field: "caughtUpReplica", url: new URL("/replica?lag=0&check_timeline=true", endpoint).href});
        }
      }
    }
    const statuses = await observe(checks.map(({url}) => url));
    assert.equal(statuses.length, checks.length, "Dependency observer returned an incomplete sample");
    for (const [index, {member, field}] of checks.entries()) {
      const status = member[field] = statuses[index];
      assert.ok(status === 200 || unavailable.has(status), `Unexpected ${field} status ${status} for ${member.id}`);
    }
    for (const cluster of clusters) {
      assert.ok(report[cluster].filter(member => member.primary === 200).length <= 1,
        "More than one writable PostgreSQL member observed for " + cluster);
    }
    return report;
  }

  const writer = (report, group) => report[group].find(member => member.primary === 200);
  const healthy = member => member.health === 200;
  const lost = member => member.region === primary;
  const outside = member => member.region !== primary;
  return {
    evidence,
    async baseline(primaryRegion) {
      primary = primaryRegion;
      evidence.primaryRegion = primaryRegion;
      for (const group of groups) {
        assert.ok(members.some(member => member.group === group && lost(member)),
          `Configure at least one ${group} member in the failed region`);
      }
      for (const group of clusters) {
        assert.ok(members.some(member => member.group === group && outside(member)),
          `Configure at least one surviving PostgreSQL member for ${group}`);
      }
      assert.ok(config.witnesses.filter(outside).length >= witnessQuorum, "Consensus has no quorum outside the failed region");
      assert.ok(config.objectStores.filter(outside).length >= attachmentWriteQuorum, "Too few attachment stores outside the failed region");
      const report = await sample("baseline");
      assert.ok(groups.every(group => report[group].every(healthy)), "Every configured dependency must start healthy");
      for (const cluster of clusters) {
        assert.equal(writer(report, cluster)?.region, primary, "The initial PostgreSQL writer must be in the failed region for " + cluster);
      }
    },
    async outage() {
      const report = await sample("outage");
      const primaryUnavailable = groups.every(group =>
        report[group].filter(lost).every(member => !healthy(member) && member.primary !== 200));
      const promoted = clusters.every(group => report[group].some(member => outside(member) && healthy(member) && member.primary === 200));
      return primaryUnavailable && promoted && report.witnesses.filter(healthy).length >= witnessQuorum &&
        report.objectStores.filter(healthy).length >= attachmentWriteQuorum;
    },
    async restored() {
      const report = await sample("restored");
      return groups.every(group => report[group].every(healthy)) && clusters.every(group => {
        const promoted = writer(evidence.outage, group);
        return writer(report, group)?.id === promoted.id && report[group].filter(lost).every(member => member.caughtUpReplica === 200);
      });
    }
  };
}
