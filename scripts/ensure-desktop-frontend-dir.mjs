// Tauri runs the beforeBuildCommand through `cmd /S /C` on Windows, which mangles double quotes, so the hook is this file and holds none.
import { mkdirSync } from 'node:fs';

mkdirSync('src-tauri/frontend', { recursive: true });
