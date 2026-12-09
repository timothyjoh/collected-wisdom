import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { command, write } from './storage.mjs';

const label = 'com.collected-wisdom.updater';
const xml = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export async function schedule(action, projectDir) {
  if (process.platform !== 'darwin') throw new Error('The built-in scheduler requires macOS. On other systems, schedule `node src/cli.mjs due` hourly.');
  const domain = `gui/${process.getuid()}`, file = path.join(os.homedir(), 'Library/LaunchAgents', `${label}.plist`);
  if (action === 'status') {
    try { return (await command('launchctl', ['print', `${domain}/${label}`])).stdout; }
    catch { return `Not loaded: ${label}`; }
  }
  if (action === 'remove') {
    try { await command('launchctl', ['bootout', `${domain}/${label}`]); } catch (e) { if (!/Could not find|No such process/.test(e.message)) throw e; }
    fs.rmSync(file, { force: true });
    return `Removed ${label}. Knowledge folders were retained.`;
  }
  if (action !== 'install') throw new Error('Use schedule install, status, or remove');
  const runtime = path.join(projectDir, '.runtime');
  fs.mkdirSync(runtime, { recursive: true });
  const searchPath = [...new Set([path.dirname(process.execPath), path.join(os.homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'])].join(':');
  const plist = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${xml(process.execPath)}</string><string>${xml(path.join(projectDir, 'src/cli.mjs'))}</string><string>due</string></array>
<key>WorkingDirectory</key><string>${xml(projectDir)}</string>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(searchPath)}</string></dict>
<key>StartInterval</key><integer>3600</integer><key>RunAtLoad</key><true/>
<key>StandardOutPath</key><string>${xml(path.join(runtime, 'scheduler.log'))}</string>
<key>StandardErrorPath</key><string>${xml(path.join(runtime, 'scheduler.error.log'))}</string>
</dict></plist>\n`;
  write(file, plist);
  await command('plutil', ['-lint', file]);
  try { await command('launchctl', ['bootout', `${domain}/${label}`]); } catch (e) { if (!/Could not find|No such process/.test(e.message)) throw e; }
  await command('launchctl', ['bootstrap', domain, file]);
  return `Installed ${file}. Checks hourly while this user is logged in; sources control their own ingestion and reporting intervals.`;
}
