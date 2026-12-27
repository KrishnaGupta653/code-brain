import fs from 'fs';

/** package.json is the one place the version is set. */
export const VERSION: string = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
