import Link from 'next/link';
import { BarriersClient } from '@/components/BarriersClient';
import { isActionDenied } from '@/domain/actionResult';
import { loadBarriersPageData, withOptionalPageActor } from '@/server/pageLoaders';

export const dynamic = 'force-dynamic';

export default async function BarriersPage() {
  return withOptionalPageActor(async (actor) => {
    const { shell, data } = await loadBarriersPageData(actor.personId, {
      mfaVerified: actor.mfaVerified,
    });

    if (isActionDenied(data) || !data.ok) {
      return (
        <section
          className="home-panel"
          role="alert"
          data-testid="barriers-access-denied"
          style={{ margin: 24 }}
        >
          <div className="panel-header">
            <h1 className="panel-title">Access denied</h1>
          </div>
          <div className="panel-body padded">
            <p className="muted" style={{ marginBottom: 14 }}>
              403 — You do not have permission to view or manage information barriers. Information
              barriers are restricted to Risk &amp; Compliance and Managing Partners.
            </p>
            <Link href="/" className="btn btn--secondary btn--sm">
              Return to Home
            </Link>
          </div>
        </section>
      );
    }

    return (
      <BarriersClient
        initialBarriers={data.barriers}
        activeEmployees={data.activeEmployees}
        eligibleApprovers={data.eligibleApprovers}
        accessibleMatters={data.accessibleMatters}
        canManage={data.canManage}
        mfaVerified={data.mfaVerified}
        currentUserId={shell.currentUserId}
      />
    );
  }, '/barriers');
}
