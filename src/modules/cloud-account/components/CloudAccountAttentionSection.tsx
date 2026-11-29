import { useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  ExternalLink,
  LogIn,
  RefreshCw,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import type { CloudAccountView } from '@/modules/cloud-account/services/cloud-account-view';
import { getCloudAccountBlockedStatusLabel } from '@/modules/cloud-account/utils/accountValidationStatus';
import { useOpenAccountValidationLink } from '@/modules/cloud-account/hooks/useOpenAccountValidationLink';
import { CloudAccountLoginDialog } from '@/modules/cloud-account/components/CloudAccountLoginDialog';
import { ClearServiceDisabledDialog } from '@/modules/cloud-account/components/ClearServiceDisabledDialog';

interface CloudAccountAttentionSectionProps {
  accounts: CloudAccountView[];
  isCheckingAll: boolean;
  refreshingAccountId?: string;
  deletingAccountId?: string;
  onCheckAll: () => void;
  onRefresh: (accountId: string) => void;
  onDelete: (accountId: string) => void;
}

function AttentionAccountRow({
  account,
  isRefreshing,
  isDeleting,
  onRefresh,
  onDelete,
}: {
  account: CloudAccountView;
  isRefreshing: boolean;
  isDeleting: boolean;
  onRefresh: (accountId: string) => void;
  onDelete: (accountId: string) => void;
}) {
  const { t } = useTranslation();
  const validationLink = useOpenAccountValidationLink();
  const [isReauthOpen, setIsReauthOpen] = useState(false);

  const statusLabel = getCloudAccountBlockedStatusLabel(account, t);
  const isDisabled =
    account.status_reason === 'service_disabled' || Boolean(account.health?.service_disabled);
  const hasVerificationLink = Boolean(account.health?.validation?.has_verification_link);
  const appealUrl = account.health?.service_disabled?.has_appeal_link
    ? account.health.service_disabled.appeal_url
    : undefined;
  const canSignInAgain =
    !isDisabled &&
    (Boolean(account.health?.validation) ||
      Boolean(account.health?.oauth?.refresh_blocked) ||
      account.status === 'expired' ||
      account.status_reason === 'validation_required' ||
      account.status_reason === 'oauth_reauth');

  return (
    <div
      data-slot="cloud-account-attention-row"
      className="border-destructive/15 flex flex-wrap items-center justify-between gap-3 border-t px-4 py-3"
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate text-sm font-medium">
            {account.name || t('cloud.card.unknown')}
          </span>
          {statusLabel && (
            <Badge
              variant="outline"
              className="border-destructive/30 bg-destructive/10 text-destructive text-xs font-medium"
            >
              {statusLabel}
            </Badge>
          )}
        </div>
        <p className="text-muted-foreground mt-0.5 truncate text-xs">{account.email}</p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {hasVerificationLink && (
          <Button
            variant="destructive"
            size="sm"
            className="h-7 gap-1.5 px-2.5 text-xs"
            disabled={validationLink.isPending}
            onClick={() => validationLink.open(account.id)}
          >
            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
            {t('cloud.card.completeValidation')}
          </Button>
        )}

        {canSignInAgain && (
          <>
            <Button
              variant="outline"
              size="sm"
              className="h-7 gap-1.5 px-2.5 text-xs"
              onClick={() => setIsReauthOpen(true)}
            >
              <LogIn className="h-3.5 w-3.5" aria-hidden="true" />
              {t('cloud.card.signInAgain')}
            </Button>
            <CloudAccountLoginDialog
              hideTrigger
              open={isReauthOpen}
              onOpenChange={setIsReauthOpen}
              reauthAccount={{ id: account.id, email: account.email }}
            />
          </>
        )}

        {appealUrl && (
          <Button
            variant="destructive"
            size="sm"
            className="h-7 gap-1.5 px-2.5 text-xs"
            onClick={() => window.open(appealUrl, '_blank', 'noopener,noreferrer')}
          >
            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
            {t('cloud.card.submitAppeal')}
          </Button>
        )}

        {account.health?.service_disabled && <ClearServiceDisabledDialog accountId={account.id} />}

        <Button
          variant="outline"
          size="sm"
          className="h-7 gap-1.5 px-2.5 text-xs"
          disabled={isRefreshing}
          onClick={() => onRefresh(account.id)}
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${isRefreshing ? 'animate-spin' : ''}`}
            aria-hidden="true"
          />
          {t('cloud.attention.recheck')}
        </Button>

        <Button
          variant="ghost"
          size="icon-xs"
          className="text-muted-foreground hover:text-destructive"
          disabled={isDeleting}
          aria-label={t('cloud.card.delete')}
          title={t('cloud.card.delete')}
          onClick={() => onDelete(account.id)}
        >
          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}

export function CloudAccountAttentionSection({
  accounts,
  isCheckingAll,
  refreshingAccountId,
  deletingAccountId,
  onCheckAll,
  onRefresh,
  onDelete,
}: CloudAccountAttentionSectionProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(true);

  if (accounts.length === 0) {
    return null;
  }

  return (
    <section
      data-slot="cloud-account-attention-section"
      aria-label={t('cloud.attention.title')}
      className="border-destructive/30 bg-destructive/5 rounded-lg border"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <ShieldAlert
            className="text-destructive mt-0.5 h-4 w-4 shrink-0"
            aria-hidden="true"
          />
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold">{t('cloud.attention.title')}</h2>
              <Badge
                variant="outline"
                className="border-destructive/30 bg-destructive/10 text-destructive tabular-nums text-xs"
              >
                {accounts.length}
              </Badge>
            </div>
            <p className="text-muted-foreground mt-0.5 text-xs">
              {t('cloud.attention.description')}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            className="h-7 gap-1.5 px-2.5 text-xs"
            disabled={isCheckingAll}
            onClick={onCheckAll}
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${isCheckingAll ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            {t('cloud.attention.check-all')}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="h-7 gap-1 px-2 text-xs"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? (
              <>
                {t('cloud.attention.hide')}
                <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
              </>
            ) : (
              <>
                {t('cloud.attention.show')}
                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
              </>
            )}
          </Button>
        </div>
      </div>

      {expanded && (
        <div>
          {accounts.map((account) => (
            <AttentionAccountRow
              key={account.id}
              account={account}
              isRefreshing={refreshingAccountId === account.id}
              isDeleting={deletingAccountId === account.id}
              onRefresh={onRefresh}
              onDelete={onDelete}
            />
          ))}
        </div>
      )}
    </section>
  );
}
