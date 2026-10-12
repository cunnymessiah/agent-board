#!/usr/bin/env node
// Entry point. node:sqlite still emits an ExperimentalWarning on Node 22-24; that
// noise would land in hook output and the human's terminal, so drop that one
// warning before anything imports node:sqlite, then load the real CLI.
const emitWarning = process.emitWarning;
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const text = typeof warning === 'string' ? warning : warning?.message;
  if (typeof text === 'string' && text.includes('SQLite is an experimental feature')) return;
  return (emitWarning as (...a: unknown[]) => void).call(process, warning, ...rest);
}) as typeof process.emitWarning;

const { main } = await import('./main.ts');
process.exitCode = await main(process.argv.slice(2));
