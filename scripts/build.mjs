import { execFileSync } from 'node:child_process';
import { cp, mkdir } from 'node:fs/promises';

execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.json'], { stdio: 'inherit' });
await mkdir('dist/runtime/migrations', { recursive: true });
await cp('src/runtime/migrations', 'dist/runtime/migrations', { recursive: true });
await cp('src/runtime/sandbox', 'dist/runtime/sandbox', { recursive: true });
