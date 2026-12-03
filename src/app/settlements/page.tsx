import { redirect } from 'next/navigation';
import { requireAdmin } from '@/lib/auth-guard';
import { getDriverSettlementsWorkspace } from '@/lib/settlement-actions';
import { DriverSettlementsClient } from '@/components/DriverSettlementsClient';

export const metadata = {
    title: 'Driver Batta & Settlements | Vigil Tour Management Platform',
    description: 'Calculate and settle driver batta, night halts, allowances, and advances.',
};

export default async function DriverSettlementsPage() {
    const authCheck = await requireAdmin();
    if (!authCheck.authorized) {
        if (authCheck.error === 'Not authenticated' || authCheck.error.includes('revoked')) {
            redirect('/login');
        }
        redirect('/');
    }

    const res = await getDriverSettlementsWorkspace();
    if (!res.success || !res.data) {
        redirect('/');
    }

    return (
        <div className="container mx-auto py-8 px-4 max-w-6xl">
            <DriverSettlementsClient initialData={res.data} />
        </div>
    );
}
