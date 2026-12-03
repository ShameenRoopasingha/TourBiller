'use client';

import { useState, useEffect, useRef } from 'react';
import { Bell, AlertTriangle, FileText, Calendar, Banknote, ShieldAlert } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Button } from '@/components/ui/button';
import Link from 'next/link';
import { fireEmergencySystemNotification } from '@/lib/system-notifications';

type DashboardAlert = { id: string; entityId?: string; title: string; message: string; type: string };

export function NotificationBell() {
    const [alerts, setAlerts] = useState<DashboardAlert[]>([]);
    const [loading, setLoading] = useState(true);
    const [open, setOpen] = useState(false);

    const prevBreakdownsRef = useRef<Set<string>>(new Set());
    const prevHandoversRef = useRef<Set<string>>(new Set());
    const isFirstBellLoadRef = useRef<boolean>(true);

    useEffect(() => {
        const fetchAlerts = async () => {
            try {
                const response = await fetch('/api/dashboard/notifications');
                const result = await response.json();
                if (response.ok && result.success && result.data) {
                    const fetchedAlerts = result.data.maintenanceAlerts || [];
                    
                    // Filter out dismissed EXPENSE alerts
                    const dismissed = JSON.parse(localStorage.getItem('dismissedAlerts') || '[]');
                    const filteredAlerts = fetchedAlerts.filter((a: DashboardAlert) => 
                        !(a.type === 'EXPENSE' && dismissed.includes(a.id))
                    );
                    
                    // Trigger sound & OS notifications if a new breakdown or handover arrives
                    const currentBreakdowns = new Set<string>(
                        filteredAlerts.filter((a: DashboardAlert) => a.type === 'BREAKDOWN').map((a: DashboardAlert) => a.id)
                    );
                    const currentHandovers = new Set<string>(
                        filteredAlerts.filter((a: DashboardAlert) => a.type === 'HANDOVER').map((a: DashboardAlert) => a.id)
                    );

                    if (!isFirstBellLoadRef.current) {
                        const newBreakdown = filteredAlerts.find((a: DashboardAlert) => a.type === 'BREAKDOWN' && !prevBreakdownsRef.current.has(a.id));
                        const newHandover = filteredAlerts.find((a: DashboardAlert) => a.type === 'HANDOVER' && !prevHandoversRef.current.has(a.id));

                        if (newBreakdown) {
                            fireEmergencySystemNotification({
                                type: 'BREAKDOWN',
                                vehicleNo: newBreakdown.title || 'Fleet Vehicle',
                                driverName: 'Dispatch Alert',
                                details: newBreakdown.message,
                                bookingId: newBreakdown.entityId,
                            });
                        } else if (newHandover) {
                            fireEmergencySystemNotification({
                                type: 'HANDOVER',
                                vehicleNo: newHandover.title || 'Fleet Vehicle',
                                driverName: 'Dispatch Alert',
                                details: newHandover.message,
                                bookingId: newHandover.entityId,
                            });
                        }
                    } else {
                        isFirstBellLoadRef.current = false;
                    }

                    prevBreakdownsRef.current = currentBreakdowns;
                    prevHandoversRef.current = currentHandovers;
                    setAlerts(filteredAlerts);
                } else {
                    setAlerts([]);
                }
            } catch (error) {
                console.error("Failed to fetch alerts", error);
            } finally {
                setLoading(false);
            }
        };

        fetchAlerts();
        const interval = setInterval(fetchAlerts, 60000); // Poll every 60s
        
        // Listen for custom events that should trigger an instant refresh
        window.addEventListener('expense-added', fetchAlerts);
        
        return () => {
            clearInterval(interval);
            window.removeEventListener('expense-added', fetchAlerts);
        };
    }, []);

    const unreadCount = alerts.length;

    const clearAll = () => {
        // Find all EXPENSE alerts currently shown
        const expenseAlerts = alerts.filter(a => a.type === 'EXPENSE');
        
        if (expenseAlerts.length > 0) {
            // Save their IDs to localStorage so they don't reappear
            const dismissed = JSON.parse(localStorage.getItem('dismissedAlerts') || '[]');
            const newDismissed = [...dismissed, ...expenseAlerts.map(a => a.id)];
            
            // Keep array size manageable (only keep last 100)
            if (newDismissed.length > 100) {
                newDismissed.splice(0, newDismissed.length - 100);
            }
            
            localStorage.setItem('dismissedAlerts', JSON.stringify(newDismissed));
            
            // Keep non-expense alerts (Maintenance, Billing, etc)
            setAlerts(alerts.filter(a => a.type !== 'EXPENSE'));
        }
        
        // Don't close the popover if there are still important alerts
        if (alerts.filter(a => a.type !== 'EXPENSE').length === 0) {
            setOpen(false);
        }
    };

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
                <Button variant="outline" size="icon" className="relative rounded-full shadow-sm bg-background/80 backdrop-blur-sm border-muted">
                    <Bell className="h-5 w-5 text-gray-600 dark:text-gray-300" />
                    {unreadCount > 0 && (
                        <span className="absolute -top-1 -right-1 flex h-5 w-5 items-center justify-center rounded-full bg-red-500 text-[10px] font-bold text-white shadow-sm ring-2 ring-white dark:ring-background">
                            {unreadCount}
                        </span>
                    )}
                </Button>
            </PopoverTrigger>
            <PopoverContent className="w-80 p-0 mr-4 mt-2" align="end">
                <div className="flex items-center justify-between px-4 py-3 border-b bg-muted/30">
                    <h3 className="font-semibold flex items-center gap-2">
                        <Bell className="h-4 w-4" /> Notifications
                    </h3>
                    <div className="flex items-center gap-2">
                        {alerts.some(a => a.type === 'EXPENSE') && (
                            <button onClick={clearAll} className="text-[10px] text-muted-foreground hover:text-foreground">
                                Clear Info
                            </button>
                        )}
                        <span className="text-xs bg-muted px-2 py-1 rounded-full font-medium">
                            {unreadCount} New
                        </span>
                    </div>
                </div>
                <div className="max-h-[400px] overflow-y-auto">
                    {loading ? (
                        <div className="p-4 text-center text-sm text-muted-foreground">Loading...</div>
                    ) : alerts.length === 0 ? (
                        <div className="p-8 text-center text-sm text-muted-foreground flex flex-col items-center gap-2">
                            <Bell className="h-8 w-8 text-muted-foreground/30" />
                            No new notifications
                        </div>
                    ) : (
                        <div className="flex flex-col">
                            {alerts.map((alert, i) => {
                                let href = '/dashboard';
                                if (alert.type === 'HANDOVER' || alert.type === 'BREAKDOWN') href = alert.entityId ? `/bookings/${alert.entityId}` : '/bookings';
                                else if (alert.type === 'BILLING') href = '/bills';
                                else if (alert.type === 'TOUR') href = '/bookings';
                                else if (alert.type === 'MAINTENANCE') href = `/vehicles?expenseVehicleNo=${encodeURIComponent(alert.title)}`;
                                else if (alert.type === 'DRIVER_LICENSE') href = '/users';
                                else if (alert.type === 'EXPENSE') href = '/reports';

                                return (
                                    <Link 
                                        key={i} 
                                        href={href}
                                        onClick={() => setOpen(false)}
                                        className={`flex gap-3 p-4 border-b last:border-0 hover:bg-muted/50 transition-colors cursor-pointer ${
                                            alert.type === 'HANDOVER' ? 'bg-amber-500/5 hover:bg-amber-500/10' :
                                            alert.type === 'BREAKDOWN' ? 'bg-red-500/5 hover:bg-red-500/10' : ''
                                        }`}
                                    >
                                        <div className="mt-0.5 flex-shrink-0">
                                            <div className={`h-8 w-8 rounded-full flex items-center justify-center ${
                                                alert.type === 'HANDOVER' ? 'bg-amber-100 dark:bg-amber-900/40 text-amber-600 dark:text-amber-400' :
                                                alert.type === 'BREAKDOWN' ? 'bg-red-100 dark:bg-red-900/40 text-red-600 dark:text-red-400 animate-pulse' :
                                                alert.type === 'BILLING' ? 'bg-orange-100 dark:bg-orange-900/30 text-orange-600 dark:text-orange-400' : 
                                                alert.type === 'TOUR' ? 'bg-blue-100 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400' :
                                                alert.type === 'EXPENSE' ? 'bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-400' :
                                                'bg-red-100 dark:bg-red-900/30 text-red-600 dark:text-red-400'
                                            }`}>
                                                {alert.type === 'BREAKDOWN' ? (
                                                    <ShieldAlert className="h-4 w-4" />
                                                ) : alert.type === 'HANDOVER' ? (
                                                    <AlertTriangle className="h-4 w-4" />
                                                ) : alert.type === 'BILLING' ? (
                                                    <FileText className="h-4 w-4" />
                                                ) : alert.type === 'TOUR' ? (
                                                    <Calendar className="h-4 w-4" />
                                                ) : alert.type === 'EXPENSE' ? (
                                                    <Banknote className="h-4 w-4" />
                                                ) : (
                                                    <AlertTriangle className="h-4 w-4" />
                                                )}
                                            </div>
                                        </div>
                                        <div className="flex flex-col gap-1 w-full justify-center">
                                            <p className="text-sm font-medium leading-none">{alert.title}</p>
                                            <p className="text-xs text-muted-foreground">{alert.message}</p>
                                        </div>
                                    </Link>
                                );
                            })}
                        </div>
                    )}
                </div>
            </PopoverContent>
        </Popover>
    );
}
