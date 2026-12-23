import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { runChecks, verificationSteps, type StepRunner } from './check.ts';

export type GitCheckRunner = (args: string[]) => Promise<{ code: number; signal?: string | null }>;

async function checkDocumentLinks(root: string): Promise<string[]> {
  const bad: string[] = [];
  const resolvedRoot = path.resolve(root);
  const docsDir = path.join(resolvedRoot, 'docs');
  const docsEntries = await readdir(docsDir, { withFileTypes: true })
    .catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? [] : Promise.reject(error));
  const docFiles = [
    'README.md',
    'AGENTS.md',
    'CONTEXT.md',
    'DESIGN.md',
    ...docsEntries.filter(entry => entry.isFile() && entry.name.endsWith('.md')).map(entry => `docs/${entry.name}`),
  ];
  for (const file of docFiles) {
    let source: string;
    try { source = await readFile(path.join(resolvedRoot, file), 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    const stripped = source
      .replace(/```[\s\S]*?```/gu, '')
      .replace(/`[^`\n]+`/gu, '');
    for (const match of stripped.matchAll(/\[[^\]]*\]\(([^)]+)\)/gu)) {
      const rawTarget = match[1].trim().replace(/\s+["'][^"']*["']$/u, '').split('#')[0];
      if (!rawTarget || /^[a-z]+:/iu.test(rawTarget) || rawTarget.startsWith('#')) continue;
      let target: string;
      try { target = decodeURIComponent(rawTarget); }
      catch { bad.push(`${file}: ${rawTarget}`); continue; }
      const resolved = path.resolve(resolvedRoot, path.dirname(file), target);
      const rel = path.relative(resolvedRoot, resolved);
      if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        bad.push(`${file}: ${rawTarget}`);
        continue;
      }
      try { await lstat(resolved); } catch { bad.push(`${file}: ${rawTarget}`); }
    }
  }
  return bad;
}

/** Run local verification using injected command runners; importing this service does no work. */
export async function verify(root: string, docOnly: boolean, runner: StepRunner, gitRunner: GitCheckRunner, browser = false) {
  const steps = verificationSteps(docOnly, browser);
  const checked = await runChecks(steps, runner);
  if (checked.status !== 'passed') return { ...checked, status: 'failed' as const };
  const bad = await checkDocumentLinks(root);
  if (bad.length) {
    return { status: 'failed' as const, results: [...checked.results, { step: 'docs-links', exitCode: 1, signal: null }], failures: bad };
  }
  const results = [...checked.results];
  for (const [step, args] of [['git diff --check', ['diff', '--check']], ['git diff --cached --check', ['diff', '--cached', '--check']]] as const) {
    let result: { code: number; signal?: string | null };
    try { result = await gitRunner([...args]); } catch { result = { code: 1 }; }
    const item = { step, exitCode: result.code, signal: result.signal ?? null };
    results.push(item);
    if (item.exitCode !== 0 || item.signal) return { status: 'failed' as const, results, failure: item };
  }
  return { status: 'passed' as const, mode: docOnly ? 'docs' as const : 'full' as const,
    steps: [...steps.map(([name]) => name), 'docs-links', 'git diff --check', 'git diff --cached --check'] };
}
