import fs from 'node:fs';
import path from 'node:path';
import { CloudAccountRepo } from '@/modules/cloud-account/persistence/cloudHandler';
import { isAccountOAuthRecoveryBlocked } from '@/modules/cloud-account/persistence/oauth-recovery-service';
import { refreshAccountQuotaCore } from '@/modules/cloud-account/services/cloud-account-quota-refresh.service';
import type { CloudAccount } from '@/modules/cloud-account/types';
import { logger } from '@/shared/logging/logger';
import { WorkspaceProfileRepo } from '../persistence/workspace-profile-repo';
import type { WorkspaceProfile, WorkspaceProfileStatus } from '../types';
import { getWorkspaceAccountMinQuotaPercentage } from '../utils/workspace-account-status';
import { WorkspaceLifecycleService } from './workspace-lifecycle.service';
import { WorkspaceProfileService } from './workspace-profile.service';

export interface WorkspaceAutoSwitchDependencies {
  listProfiles: () => Promise<WorkspaceProfile[]>;
  getStatuses: (profiles: WorkspaceProfile[]) => Promise<WorkspaceProfileStatus[]>;
  getAccounts: () => Promise<CloudAccount[]>;
  isAccountDepleted: (account: CloudAccount) => boolean;
  isOAuthBlocked: (accountId: string) => boolean;
  switchWorkspaceAccount: (workspaceId: string, accountId: string) => Promise<void>;
  probeLiveVerificationError?: (
    profile: WorkspaceProfile,
    activeAccount: CloudAccount,
  ) => Promise<CloudAccount | null>;
}

export interface WorkspaceAutoSwitchResult {
  workspaceId: string;
  fromAccountId: string;
  toAccountId: string;
}

const LIVE_VERIFICATION_ERROR_PATTERN =
  /PERMISSION_DENIED\s*\(code 403\):\s*Verify your account to continue/i;
const LOG_TAIL_BYTES = 16 * 1024;

export function isWorkspaceAccountHealthBlocked(account: CloudAccount): boolean {
  return Boolean(
    account.status !== 'active' ||
      account.status_reason === 'validation_required' ||
      account.status_reason === 'service_disabled' ||
      account.health?.validation?.status === 'requires_action' ||
      account.health?.service_disabled ||
      account.health?.oauth?.refresh_blocked,
  );
}

function getAverageQuotaPercentage(account: CloudAccount): number {
  const models = Object.values(account.quota?.models ?? {});
  if (models.length === 0) {
    return 0;
  }
  const sum = models.reduce((total, model) => total + model.percentage, 0);
  return sum / models.length;
}

function hasRecentWorkspaceVerificationLogError(profile: WorkspaceProfile): boolean {
  const logDir = path.join(profile.userDataDir, 'home', '.gemini', 'antigravity', 'log');
  if (!fs.existsSync(logDir)) {
    return false;
  }

  let newestLogPath: string | null = null;
  let newestMtimeMs = 0;

  try {
    const entries = fs.readdirSync(logDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !/^cli-.*\.log$/i.test(entry.name)) {
        continue;
      }
      const fullPath = path.join(logDir, entry.name);
      const stat = fs.statSync(fullPath);
      if (stat.mtimeMs > newestMtimeMs) {
        newestMtimeMs = stat.mtimeMs;
        newestLogPath = fullPath;
      }
    }
  } catch {
    return false;
  }

  if (!newestLogPath) {
    return false;
  }
  if (profile.lastLaunchedAt && newestMtimeMs < profile.lastLaunchedAt) {
    return false;
  }

  try {
    const fd = fs.openSync(newestLogPath, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const start = Math.max(0, size - LOG_TAIL_BYTES);
      const buffer = Buffer.alloc(size - start);
      fs.readSync(fd, buffer, 0, buffer.length, start);
      return LIVE_VERIFICATION_ERROR_PATTERN.test(buffer.toString('utf8'));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

async function defaultProbeLiveVerificationError(
  profile: WorkspaceProfile,
  activeAccount: CloudAccount,
): Promise<CloudAccount | null> {
  if (!hasRecentWorkspaceVerificationLogError(profile)) {
    return null;
  }
  try {
    logger.info(
      `WorkspaceAutoSwitch: Detected 403 verification error in "${profile.name}" log; probing health for ${activeAccount.email}`,
    );
    return await refreshAccountQuotaCore(activeAccount.id);
  } catch (error) {
    logger.warn(`WorkspaceAutoSwitch: Live health probe failed for ${activeAccount.email}`, error);
    return (await CloudAccountRepo.getAccount(activeAccount.id)) ?? null;
  }
}

function pickBestCandidateAccount(
  profile: WorkspaceProfile,
  accountMap: Map<string, CloudAccount>,
  deps: Pick<WorkspaceAutoSwitchDependencies, 'isAccountDepleted' | 'isOAuthBlocked'>,
): CloudAccount | null {
  const accountPoolIds = profile.accountIds ?? [profile.accountId];
  const candidates: CloudAccount[] = [];
  for (const candidateId of accountPoolIds) {
    if (candidateId === profile.accountId) {
      continue;
    }
    const candidate = accountMap.get(candidateId);
    if (!candidate) {
      continue;
    }
    if (deps.isOAuthBlocked(candidate.id)) {
      continue;
    }
    if (isWorkspaceAccountHealthBlocked(candidate) || !candidate.quota) {
      continue;
    }
    if (deps.isAccountDepleted(candidate)) {
      continue;
    }
    candidates.push(candidate);
  }

  if (candidates.length === 0) {
    return null;
  }

  candidates.sort((left, right) => {
    const leftMin = getWorkspaceAccountMinQuotaPercentage(left.quota) ?? 0;
    const rightMin = getWorkspaceAccountMinQuotaPercentage(right.quota) ?? 0;
    const minDiff = rightMin - leftMin;
    if (minDiff !== 0) {
      return minDiff;
    }
    return getAverageQuotaPercentage(right) - getAverageQuotaPercentage(left);
  });

  return candidates[0] ?? null;
}

export async function checkAndSwitchWorkspacesIfNeeded(
  customDeps?: Partial<WorkspaceAutoSwitchDependencies>,
): Promise<WorkspaceAutoSwitchResult[]> {
  const deps: WorkspaceAutoSwitchDependencies = {
    listProfiles: customDeps?.listProfiles ?? (() => WorkspaceProfileRepo.listProfiles()),
    getStatuses:
      customDeps?.getStatuses ?? ((profiles) => WorkspaceLifecycleService.getStatuses(profiles)),
    getAccounts: customDeps?.getAccounts ?? (() => CloudAccountRepo.getAccounts()),
    isAccountDepleted:
      customDeps?.isAccountDepleted ??
      ((account) => {
        if (account.status === 'rate_limited') {
          return true;
        }
        const min = getWorkspaceAccountMinQuotaPercentage(account.quota);
        return min !== null && min <= 5;
      }),
    isOAuthBlocked: customDeps?.isOAuthBlocked ?? isAccountOAuthRecoveryBlocked,
    switchWorkspaceAccount:
      customDeps?.switchWorkspaceAccount ??
      (async (workspaceId, accountId) => {
        await WorkspaceProfileService.update({ id: workspaceId, accountId });
      }),
    probeLiveVerificationError:
      customDeps?.probeLiveVerificationError ?? defaultProbeLiveVerificationError,
  };

  const profiles = await deps.listProfiles();
  const eligibleProfiles = profiles.filter(
    (profile) => Boolean(profile.autoSwitchEnabled) && (profile.accountIds?.length ?? 0) > 1,
  );
  if (eligibleProfiles.length === 0) {
    return [];
  }

  const [statuses, accounts] = await Promise.all([
    deps.getStatuses(eligibleProfiles),
    deps.getAccounts(),
  ]);
  const accountMap = new Map(accounts.map((account) => [account.id, account]));
  const switched: WorkspaceAutoSwitchResult[] = [];

  for (const [index, profile] of eligibleProfiles.entries()) {
    const status = statuses[index];
    if (!status?.running) {
      continue;
    }

    let activeAccount = accountMap.get(profile.accountId);
    if (activeAccount && !isWorkspaceAccountHealthBlocked(activeAccount) && deps.probeLiveVerificationError) {
      const probed = await deps.probeLiveVerificationError(profile, activeAccount);
      if (probed) {
        activeAccount = probed;
        accountMap.set(probed.id, probed);
      }
    }

    const needsSwitch =
      !activeAccount ||
      isWorkspaceAccountHealthBlocked(activeAccount) ||
      deps.isAccountDepleted(activeAccount);
    if (!needsSwitch) {
      continue;
    }

    const nextAccount = pickBestCandidateAccount(profile, accountMap, deps);
    if (!nextAccount) {
      logger.warn(
        `WorkspaceAutoSwitch: No healthy backup account available in workspace "${profile.name}" (${profile.id})`,
      );
      continue;
    }

    try {
      logger.info(
        `WorkspaceAutoSwitch: Rotating workspace "${profile.name}" from ${activeAccount?.email ?? profile.accountId} to ${nextAccount.email}`,
      );
      await deps.switchWorkspaceAccount(profile.id, nextAccount.id);
      switched.push({
        workspaceId: profile.id,
        fromAccountId: profile.accountId,
        toAccountId: nextAccount.id,
      });
    } catch (error) {
      logger.error(
        `WorkspaceAutoSwitch: Failed to rotate workspace "${profile.name}" (${profile.id})`,
        error,
      );
    }
  }

  return switched;
}
