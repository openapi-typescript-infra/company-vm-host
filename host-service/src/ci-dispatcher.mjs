import fs from 'node:fs';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { HostClient } from './client.mjs';
import { loadConfig, readPrivate } from './config.mjs';

export function dispatchTarget(config, {company = 'parktab', repo = `${company}/${company}`} = {}) {
  const tenant = Object.hasOwn(config.companies, company) && config.companies[company];
  if (!tenant) throw new Error('Unknown dispatcher company');
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error('Invalid dispatcher repository');
  const owner = repo.split('/')[0].toLowerCase();
  const github = Object.values(tenant.profiles).map(p => p.recipes?.['github-runner']?.github).find(g => g?.org.toLowerCase() === owner);
  if (!github) throw new Error('Repository owner does not match the company runner configuration');
  return {company, repo, tenant, tokenFile: github.tokenFile};
}

export function dispatchOptions(args) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--check') continue;
    if (!['--company', '--repo'].includes(args[i]) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error('Use --company <company> and --repo <owner/repo>');
    const key = args[i].slice(2);
    options[key] = args[++i];
  }
  return options;
}

export function chooseProfile(jobs, profiles) {
  for (const job of jobs) {
    if (job.status !== 'queued' || !Array.isArray(job.labels)) continue;
    const requested = job.labels.map(x => x.toLowerCase());
    if (!requested.includes('self-hosted')) continue;
    // Generic backend jobs prefer Linux; explicit Apple labels select macOS.
    for (const name of ['linux-docker', 'ios']) {
      const offered = profiles[name]?.recipes?.['github-runner']?.github?.labels?.map(x => x.toLowerCase()) ?? [];
      if (requested.every(x => offered.includes(x))) return name;
    }
  }
  return null;
}
async function releaseWorker(client, id) {
  for (let attempt = 0; ; attempt++) {
    try {
      await client.call('DELETE', `leases/${id}`);
      return;
    } catch (error) {
      if (error.message !== 'Lease operation in progress' || attempt >= 30) throw error;
      await delay(2000);
    }
  }
}
function runWorker(client, id) {
  // The broker replies only after the job finishes. Fetch can time out
  // waiting for response headers before the runner's one-hour deadline.
  return new Promise((resolve, reject) => {
    const request = http.request(new URL(`/v1/leases/${id}/run`, client.origin), {
      method: 'POST',
      headers: { authorization: `Bearer ${client.token}`, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(3_660_000),
    }, response => {
      response.setEncoding('utf8');
      let body = '';
      response.on('data', chunk => { body += chunk; });
      response.on('error', reject);
      response.on('end', () => {
        try {
          const result = JSON.parse(body);
          if (response.statusCode !== 200) throw new Error(result.error ?? `Host status ${response.statusCode}`);
          resolve(result);
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on('error', reject);
    request.end(JSON.stringify({recipe:'github-runner'}));
  });
}
export async function queuedJobs(token, repo = 'parktab/parktab') {
  async function pages(path, key) {
    const out = [];
    for (let page = 1; ; page++) {
      const response = await fetch(`https://api.github.com/repos/${repo}/${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`, {
        headers: {authorization: `Bearer ${token}`, accept: 'application/vnd.github+json'},
        signal: AbortSignal.timeout(30000),
      });
      if (!response.ok) throw new Error(`GitHub Actions read failed: HTTP ${response.status}`);
      const items = (await response.json())[key];
      if (!Array.isArray(items)) throw new Error('Unexpected GitHub response');
      out.push(...items);
      if (items.length < 100) return out;
    }
  }
  const runs = [...await pages('actions/runs?status=queued', 'workflow_runs'), ...await pages('actions/runs?status=in_progress', 'workflow_runs')];
  const jobs = [];
  for (const run of runs.sort((a,b) => a.id-b.id)) jobs.push(...await pages(`actions/runs/${run.id}/jobs`, 'jobs'));
  return jobs;
}
async function main() {
  const config = loadConfig(process.argv[2]);
  const {company, repo, tenant, tokenFile} = dispatchTarget(config, dispatchOptions(process.argv.slice(3)));
  const client = new HostClient(`http://127.0.0.1:${config.listen.port}`, readPrivate(tenant.tokenFile));
  const token = readPrivate(tokenFile);
  const jobs = await queuedJobs(token, repo);
  if (process.argv.includes('--check')) { console.log(`GitHub Actions read access verified for ${company}: ${repo}`); return; }
  const profile = chooseProfile(jobs, tenant.profiles);
  if (!profile) return; // launchd polls again after its throttle interval.
  const active = await client.call('GET', 'leases');
  if (active.some(l => ['queued','starting','ready','running','cleaning','cleanup-failed'].includes(l.status))) return;
  const lease = await client.acquire(profile, 'ci', 7200);
  const renewal = setInterval(() => client.call('POST', `leases/${lease.id}/renew`, {}).catch(() => {}), 60000);
  try {
    await client.wait(lease.id);
    console.log(`Starting ${company}/${profile} worker for ${repo}`);
    const result = await runWorker(client, lease.id);
    console.log(`Worker exited with code ${result.exitCode}`);
  } finally {
    clearInterval(renewal);
    await releaseWorker(client, lease.id);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(e => { console.error(e.message); process.exitCode=1; });
