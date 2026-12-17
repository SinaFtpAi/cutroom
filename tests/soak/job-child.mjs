// Lightweight child process for each simulated soak job: it writes the
// job's output bytes to a real file, then reports its kernel peak RSS
// from /proc/self/status so the memory-caps check uses measured process
// peaks instead of generated numbers.
import { Buffer } from 'node:buffer';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

const outputPath = process.argv[2];
const bytes = Number(process.argv[3] ?? '1024');
const capMb = Number(process.argv[4] ?? '512');

if (!outputPath || !Number.isFinite(bytes) || bytes < 1) {
  throw new Error('job-child: output path and positive byte count are required');
}
mkdirSync(dirname(outputPath), { recursive: true });
// A small real allocation keeps the measurement non-trivial while staying
// far below worker caps under the test runner's memory limit.
const scratch = Buffer.alloc(Math.min(1024 * 1024, Math.max(64 * 1024, bytes)));
scratch.fill(7);
writeFileSync(outputPath, scratch.subarray(0, Math.min(bytes, scratch.length)));

function peakMb() {
  try {
    const status = readFileSync('/proc/self/status', 'utf8');
    const match = /^VmHWM:\s+(\d+)\s+kB$/mu.exec(status);
    if (match?.[1] !== undefined) {
      return Number(match[1]) / 1024;
    }
  } catch {
    // Fall through to rusage below on non-Linux hosts.
  }
  const usage = process.resourceUsage();
  return usage.maxRSS / 1024;
}

const output = {
  peakMb: peakMb(),
  capMb,
  bytesWritten: Math.min(bytes, scratch.length),
  file: join(outputPath),
};
process.stdout.write(`${JSON.stringify(output)}\n`);
