import { Suspense } from 'react';
import { Loader2 } from 'lucide-react';
import { Dashboard } from '@/components/Dashboard';
import { DriverDashboard } from '@/components/DriverDashboard';
import { AutoRefresh } from '@/components/AutoRefresh';
import { auth } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { redirect } from 'next/navigation';
import { requireActiveSubscription } from '@/lib/subscription';

export default async function DashboardPage() {
  const session = await auth();
  
  if (!session) {
    redirect('/login');
  }

  const companyId = (session?.user as { companyId?: string })?.companyId;
  if (companyId) {
    const subCheck = await requireActiveSubscription(companyId);
    if (!subCheck.allowed) {
      redirect('/subscription-required');
    }
  }

  const userRole = (session?.user as { role?: string })?.role || 'ADMIN';
  const userName = session?.user?.name || 'Driver';

  if (userRole === 'DRIVER') {
    // Get the user's ID directly from the JWT session without a DB trip
    const userId = (session?.user as { id?: string })?.id;

    let activeTourData = null;

    if (userId) {
      const today = new Date();
      today.setHours(0, 0, 0, 0);

      const activeBooking = await prisma.booking.findFirst({
        where: {
          driverId: userId,
          status: { in: ['CONFIRMED', 'ONGOING'] },
          startDate: { lte: new Date() },
          OR: [
            { endDate: null },
            { endDate: { gte: today } },
          ],
        },
        orderBy: { startDate: 'desc' },
      });

      if (activeBooking) {
        const vehicle = await prisma.vehicle.findUnique({
          where: { companyId_vehicleNo: { companyId: (session?.user as { companyId?: string } | undefined)?.companyId || '', vehicleNo: activeBooking.vehicleNo } },
          select: { model: true, category: true },
        });

        activeTourData = {
          bookingId: activeBooking.id,
          vehicleNo: activeBooking.vehicleNo,
          vehicleModel: vehicle?.model || undefined,
          vehicleCategory: vehicle?.category || undefined,
          customerName: activeBooking.customerName,
          destination: activeBooking.destination || undefined,
          startDate: activeBooking.startDate.toISOString(),
          endDate: activeBooking.endDate?.toISOString() || undefined,
          notes: activeBooking.notes || undefined,
        };
      }
    }

    return (
      <main className="min-h-screen max-w-lg mx-auto">
        <DriverDashboard activeTour={activeTourData} driverName={userName} />
      </main>
    );
  }

  return (
    <main className="min-h-screen">
      <div className="container mx-auto py-8">
        <div className="text-center mb-8">
          <h1 className="text-2xl sm:text-3xl md:text-4xl font-extrabold tracking-tight mb-2">
            <span className="font-heading font-black tracking-wider bg-gradient-to-r from-primary via-orange-500 to-amber-500 bg-clip-text text-transparent drop-shadow-sm">
              VIGIL
            </span>
            <span className="text-foreground invisible sm:visible"> </span>
            <span className="font-subheading font-bold text-foreground">Precision Billing</span>
          </h1>
          <p className="text-sm sm:text-base text-muted-foreground max-w-xl mx-auto font-medium">
            Smart travel management and intelligent invoicing infrastructure for modern fleets.
          </p>
        </div>

        <Suspense fallback={
          <div className="flex justify-center p-8">
            <Loader2 className="h-8 w-8 animate-spin text-primary" />
          </div>
        }>
          <Dashboard />
        </Suspense>
        
        {/* Silent auto-refresh for real-time dashboard updates */}
        <AutoRefresh intervalMs={60000} />
      </div>
    </main>
  );
}
