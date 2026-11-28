import fs from 'node:fs';
import path from 'node:path';
import { logger } from '@/shared/logging/logger';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { and, count, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { sqliteTable } from 'drizzle-orm/sqlite-core';
import { sqliteSchema } from '@/shared/persistence/database/sqlite-metadata';
import { safeSymlink } from './workspace-sharing-files';

const conversationSummaries = sqliteTable('conversation_summaries', {});

/**
 * Runtime/identity entries inside `~/.gemini/antigravity` that MUST stay isolated per workspace so
 * concurrent or rotated accounts never share one host `installation_id` or daemon/state stream.
 */
const ISOLATED_ANTIGRAVITY_RUNTIME_ENTRIES = new Set([
  'installation_id',
  'antigravity_state.pbtxt',
  'agyhub_summaries_proto.pb',
  'bin',
  'browser_recordings',
  'cache',
  'cli.log',
  'code_tracker',
  'conversation_summaries.db',
  'conversation_summaries.db-journal',
  'conversation_summaries.db-wal',
  'conversation_summaries.db-shm',
  'crashes',
  'daemon',
  'implicit',
  'log',
  'presence',
  'sidecar_data',
  '.ide_migration',
]);

function deriveWorkspaceInstallationId(isolatedHome: string): string {
  const hash = createHash('sha256')
    .update(`workspace-installation-id:${path.resolve(isolatedHome).toLowerCase()}`)
    .digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function unlinkDirectorySymlinkOnly(targetPath: string): void {
  try {
    fs.unlinkSync(targetPath);
  } catch {
    fs.rmdirSync(targetPath);
  }
}

function ensureIsolatedInstallationId(destAntigravityDir: string, srcAntigravityDir: string, isolatedHome: string): void {
  const destIdPath = path.join(destAntigravityDir, 'installation_id');
  const srcIdPath = path.join(srcAntigravityDir, 'installation_id');

  try {
    const stat = fs.lstatSync(destIdPath);
    if (stat.isSymbolicLink()) {
      fs.unlinkSync(destIdPath);
    }
  } catch {
    // Missing file is initialized below.
  }

  let existingId: string | null = null;
  if (fs.existsSync(destIdPath)) {
    try {
      existingId = fs.readFileSync(destIdPath, 'utf8').trim();
    } catch {
      existingId = null;
    }
  }

  let hostId: string | null = null;
  if (fs.existsSync(srcIdPath)) {
    try {
      hostId = fs.readFileSync(srcIdPath, 'utf8').trim();
    } catch {
      hostId = null;
    }
  }

  if (!existingId || (hostId && existingId === hostId)) {
    fs.writeFileSync(destIdPath, deriveWorkspaceInstallationId(isolatedHome), 'utf8');
  }
}

function shareIsolatedAntigravityCustomizations(
  srcAntigravityDir: string,
  destAntigravityDir: string,
  isolatedHome: string,
): boolean {
  let complete = true;

  try {
    const destStat = fs.lstatSync(destAntigravityDir);
    if (destStat.isSymbolicLink()) {
      unlinkDirectorySymlinkOnly(destAntigravityDir);
    }
  } catch {
    // Destination doesn't exist yet.
  }

  const destIsScaffoldOnly =
    fs.existsSync(destAntigravityDir) &&
    isStaleOrScaffoldGeminiDir(destAntigravityDir, 'antigravity');

  fs.mkdirSync(destAntigravityDir, { recursive: true });
  ensureIsolatedInstallationId(destAntigravityDir, srcAntigravityDir, isolatedHome);

  const entries = fs.readdirSync(srcAntigravityDir, { withFileTypes: true });
  for (const entry of entries) {
    if (ISOLATED_ANTIGRAVITY_RUNTIME_ENTRIES.has(entry.name)) {
      continue;
    }

    const srcItem = path.join(srcAntigravityDir, entry.name);
    const destItem = path.join(destAntigravityDir, entry.name);

    let isDirectory = entry.isDirectory();
    if (entry.isSymbolicLink()) {
      try {
        isDirectory = fs.statSync(srcItem).isDirectory();
      } catch {
        continue;
      }
    } else if (!isDirectory && !entry.isFile()) {
      continue;
    }

    try {
      const destItemStat = fs.lstatSync(destItem);
      if (!destItemStat.isSymbolicLink()) {
        if (
          destIsScaffoldOnly &&
          isDirectory &&
          destItemStat.isDirectory() &&
          fs.readdirSync(destItem).length === 0
        ) {
          fs.rmdirSync(destItem);
        } else {
          // Keep physical pre-existing workspace files/directories untouched (for example custom local state).
          continue;
        }
      }
    } catch {
      // Destination entry does not exist yet.
    }

    const linked = safeSymlink(srcItem, destItem, isDirectory ? 'dir' : 'file');
    if (!linked) {
      complete = false;
    }
  }

  return complete;
}

export function isStaleOrScaffoldGeminiDir(targetDir: string, dirName: string): boolean {
  try {
    if (!fs.existsSync(targetDir)) {
      return true;
    }

    if (dirName === 'antigravity') {
      const knownAntigravityScaffoldItems = new Set([
        'bin',
        'brain',
        'builtin',
        'conversations',
        'conversation_summaries.db',
        'conversation_summaries.db-journal',
        'conversation_summaries.db-wal',
        'conversation_summaries.db-shm',
        'crashes',
        'installation_id',
        'antigravity_state.pbtxt',
      ]);
      const entries = fs.readdirSync(targetDir);
      for (const entry of entries) {
        if (!knownAntigravityScaffoldItems.has(entry)) {
          return false; // Contains custom user file/directory -> NOT stale!
        }
      }

      // 1. Check brain/ directory: does it have non-empty conversation directories?
      const brainDir = path.join(targetDir, 'brain');
      if (fs.existsSync(brainDir)) {
        try {
          const brainEntries = fs.readdirSync(brainDir);
          for (const entry of brainEntries) {
            const entryPath = path.join(brainDir, entry);
            const stat = fs.statSync(entryPath);
            if (stat.isDirectory()) {
              const files = fs.readdirSync(entryPath);
              if (files.length > 0) {
                return false; // Contains conversation transcripts/data
              }
            } else {
              return false;
            }
          }
        } catch {
          // If unreadable, treat conservatively as non-stale
          return false;
        }
      }

      // 2. Check conversations/ directory: does it have any conversation state files?
      const convDir = path.join(targetDir, 'conversations');
      if (fs.existsSync(convDir)) {
        try {
          const convEntries = fs.readdirSync(convDir);
          if (convEntries.length > 0) {
            return false;
          }
        } catch {
          return false;
        }
      }

      // 3. Check conversation_summaries.db: does it contain any conversation rows?
      const dbPath = path.join(targetDir, 'conversation_summaries.db');
      if (fs.existsSync(dbPath)) {
        let db: Database.Database | null = null;
        try {
          db = new Database(dbPath, { readonly: true, timeout: 1000 });
          const orm = drizzle(db);
          const tableCheck = orm
            .select({ name: sqliteSchema.name })
            .from(sqliteSchema)
            .where(
              and(eq(sqliteSchema.type, 'table'), eq(sqliteSchema.name, 'conversation_summaries')),
            )
            .get();
          if (tableCheck) {
            const rowCount = orm.select({ count: count() }).from(conversationSummaries).get();
            if (rowCount && typeof rowCount.count === 'number' && rowCount.count > 0) {
              return false; // Non-zero conversations recorded
            }
          }
        } catch {
          // Fallback check on db file size: fresh empty db initialized by binary is <= 20480 bytes
          try {
            const stat = fs.statSync(dbPath);
            if (stat.size > 65536) {
              return false;
            }
          } catch {
            return false;
          }
        } finally {
          if (db) {
            try {
              db.close();
            } catch {
              // ignore
            }
          }
        }
      }

      return true;
    }

    if (dirName === 'config') {
      const configFile = path.join(targetDir, 'config.json');
      if (fs.existsSync(configFile)) {
        if (fs.statSync(configFile).size > 65536) {
          return false;
        }
        const value = fs.readFileSync(configFile, 'utf8').trim();
        if (value && value !== '{}') {
          return false;
        }
      }
      const knownConfigScaffoldItems = new Set([
        'plugins',
        'projects',
        'sidecars',
        'config.json',
        'mcp_config.json',
        '.migrated',
      ]);
      const entries = fs.readdirSync(targetDir);
      for (const entry of entries) {
        if (!knownConfigScaffoldItems.has(entry)) {
          return false; // Contains custom user file (e.g. profile.json, profile.txt, skills/) -> NOT stale!
        }
      }

      // 1. Check plugins, projects, sidecars
      for (const sub of ['plugins', 'projects', 'sidecars']) {
        const subPath = path.join(targetDir, sub);
        if (fs.existsSync(subPath)) {
          try {
            if (fs.readdirSync(subPath).length > 0) {
              return false;
            }
          } catch {
            return false;
          }
        }
      }

      // 2. Check mcp_config.json: does it define custom MCP servers?
      const mcpConfigPath = path.join(targetDir, 'mcp_config.json');
      if (fs.existsSync(mcpConfigPath)) {
        try {
          const content = fs.readFileSync(mcpConfigPath, 'utf8').trim();
          if (content.length > 0) {
            const parsed = JSON.parse(content);
            if (parsed && typeof parsed === 'object') {
              const keys = Object.keys(parsed);
              if (
                keys.length > 0 &&
                !(
                  keys.length === 1 &&
                  parsed.mcpServers &&
                  Object.keys(parsed.mcpServers).length === 0
                )
              ) {
                return false; // Has custom MCP configuration
              }
            }
          }
        } catch {
          return false;
        }
      }

      return true;
    }

    if (dirName === 'skills') {
      try {
        const entries = fs.readdirSync(targetDir);
        return entries.length === 0;
      } catch {
        return false;
      }
    }

    return false;
  } catch {
    return false;
  }
}

export function provisionGeminiCustomizations(
  isolatedHome: string,
  hostGeminiDir?: string,
): boolean {
  let complete = true;
  try {
    const effectiveHostGeminiDir = hostGeminiDir ?? path.join(os.homedir(), '.gemini');
    if (!fs.existsSync(effectiveHostGeminiDir)) {
      return true;
    }

    const profileGeminiDir = path.join(isolatedHome, '.gemini');
    if (path.resolve(effectiveHostGeminiDir) === path.resolve(profileGeminiDir)) {
      return true;
    }

    fs.mkdirSync(profileGeminiDir, { recursive: true });

    const antigravitySrc = path.join(effectiveHostGeminiDir, 'antigravity');
    const antigravityDest = path.join(profileGeminiDir, 'antigravity');
    if (fs.existsSync(antigravitySrc)) {
      try {
        complete =
          shareIsolatedAntigravityCustomizations(antigravitySrc, antigravityDest, isolatedHome) &&
          complete;
      } catch (antigravityErr) {
        logger.warn(
          `Failed to reconcile isolated Gemini runtime directory "${antigravityDest}":`,
          antigravityErr,
        );
        complete = false;
      }
    }

    // Allowlisted pure customization subdirectories ONLY
    const customDirs = ['config', 'skills'];
    for (const dir of customDirs) {
      const src = path.join(effectiveHostGeminiDir, dir);
      const dest = path.join(profileGeminiDir, dir);
      if (!fs.existsSync(src)) {
        continue;
      }

      try {
        let isSymlink = false;
        try {
          const stat = fs.lstatSync(dest);
          isSymlink = stat.isSymbolicLink();
        } catch {
          isSymlink = false;
        }

        if (fs.existsSync(dest) && !isSymlink) {
          if (isStaleOrScaffoldGeminiDir(dest, dir)) {
            // Rename before replacement: even recognized scaffolding can contain future client data.
            const backup = `${dest}.sharing-backup-${randomUUID()}`;
            fs.renameSync(dest, backup);
            if (!safeSymlink(src, dest, 'dir')) {
              complete = false;
              if (!fs.lstatSync(dest, { throwIfNoEntry: false })) {
                fs.renameSync(backup, dest);
              }
            }
            continue;
          } else {
            logger.info(
              `Preserved pre-existing customized Gemini directory "${dest}" without overwriting`,
            );
            continue;
          }
        }
      } catch (reconcileErr) {
        logger.warn(`Failed to reconcile pre-existing directory "${dest}":`, reconcileErr);
        complete = false;
        continue;
      }

      complete = safeSymlink(src, dest, 'dir') && complete;
    }
  } catch (err) {
    logger.warn('Defensive error in provisionGeminiCustomizations', err);
    return false;
  }
  return complete;
}
