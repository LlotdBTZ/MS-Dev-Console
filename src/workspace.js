// Per-profile filesystem workspace. Each profile gets a real, discoverable
// folder on disk under Documents\Flightdeck, git-initialized, that serves as
// the working directory for that profile's embedded Claude Code assistant
// (scripts, exports, notes, transcripts all live here). The path is stored on
// the profile and never moves once created, so renaming a profile is safe.
'use strict';
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

function slug(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')
    .slice(0, 40) || 'profile';
}

function gitInit(dir) {
  return new Promise((resolve) => {
    execFile('git', ['init', '-q'], { cwd: dir }, (err) => {
      if (err) return resolve(false);
      // Name the first branch main, whatever the machine's git default is.
      // Best-effort: a failure leaves git's own default, which still works.
      execFile('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: dir }, () => resolve(true));
    });
  });
}

// Ensure the profile has a workspace folder on disk. Mutates profile.workspace.
// Returns the path. cloudName is a friendly label for the README.
// rootDir is the data folder (src/data-root.js), not Documents itself.
async function ensureWorkspace(profile, rootDir, cloudName) {
  if (profile.workspace && fs.existsSync(profile.workspace)) return profile.workspace;

  const dir =
    profile.workspace ||
    path.join(rootDir, `${slug(cloudName || profile.cloud)}-${slug(profile.name)}-${profile.id}`);

  fs.mkdirSync(dir, { recursive: true });

  const readme = path.join(dir, 'README.md');
  if (!fs.existsSync(readme)) {
    fs.writeFileSync(
      readme,
      `# ${profile.name}\n\n` +
        `Microsoft Dev Console workspace for the **${cloudName || profile.cloud}** profile "${profile.name}"` +
        (profile.tenant ? ` (tenant ${profile.tenant})` : '') +
        `.\n\nThis folder is the working directory for this profile's assistant. ` +
        `Scripts, exports, and notes it creates are saved here. It is a git repository, ` +
        `so you can track and review every change.\n`
    );
  }
  const ignore = path.join(dir, '.gitignore');
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, 'node_modules/\n*.log\n.env\n');

  if (!fs.existsSync(path.join(dir, '.git'))) await gitInit(dir);

  profile.workspace = dir;
  return dir;
}

module.exports = { ensureWorkspace, slug };
