import { describe, expect, it } from 'vitest';
import {
  isCloudAccountIsolatedForAttention,
  partitionCloudAccountsByHealth,
} from '@/modules/cloud-account/utils/accountValidationStatus';

describe('cloud account attention isolation', () => {
  it('isolates accounts requiring validation, OAuth re-auth, or disabled by service', () => {
    const accounts = [
      { id: 'healthy', status: 'active' as const },
      { id: 'rate-limited', status: 'rate_limited' as const },
      {
        id: 'validation-health',
        status: 'active' as const,
        health: { validation: { status: 'requires_action' } },
      },
      {
        id: 'validation-reason',
        status: 'active' as const,
        status_reason: 'validation_required',
      },
      {
        id: 'oauth-blocked',
        status: 'active' as const,
        health: { oauth: { refresh_blocked: true } },
      },
      {
        id: 'expired',
        status: 'expired' as const,
      },
      {
        id: 'service-disabled',
        status: 'active' as const,
        health: { service_disabled: { status: 'disabled' as const, reason: 'TOS_VIOLATION' } },
      },
    ];

    const { healthyAccounts, attentionAccounts } = partitionCloudAccountsByHealth(accounts);

    expect(healthyAccounts.map((account) => account.id)).toEqual(['healthy', 'rate-limited']);
    expect(attentionAccounts.map((account) => account.id)).toEqual([
      'validation-health',
      'validation-reason',
      'oauth-blocked',
      'expired',
      'service-disabled',
    ]);
  });

  it('keeps active accounts without health blocks out of isolation', () => {
    expect(
      isCloudAccountIsolatedForAttention({
        status: 'active',
        health: { oauth: { refresh_blocked: false } },
      }),
    ).toBe(false);
  });
});
