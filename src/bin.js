// Entry point of the standalone binary (bundled by scripts/build.mjs).
import { main } from './cli.js';

main(process.argv.slice(2));
