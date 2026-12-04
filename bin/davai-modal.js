#!/usr/bin/env node
/**
 * Standalone `davai-modal` entrypoint (mirrors `davai --modal ...`).
 */
import process from 'node:process';
import { runModalCli } from '../src/modal/launcher.js';

runModalCli(process.argv.slice(2))
  .then((code) => process.exit(code ?? 0))
  .catch((err) => {
    process.stderr.write(`${err?.message || err}\n`);
    process.exit(1);
  });