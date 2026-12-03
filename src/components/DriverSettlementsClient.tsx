'use client';

import React, { useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Plus, Wallet, CheckCircle2, Clock, Printer, Trash2, Loader2, Banknote } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from '@/components/ui/dialog';
import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
} from '@/components/ui/table';
import { notify } from '@/lib/notifications';
import { formatCurrency } from '@/lib/calculations';
import { formatAppDate } from '@/lib/date-utils';
import type { SettlementsWorkspaceData } from '@/lib/settlement-actions';

export function DriverSettlementsClient({ initialData }: { initialData: SettlementsWorkspaceData }) {
    const router = useRouter();
    const { settlements, drivers, recentBookings, currency, companyName } = initialData;

    const [filterDriverId, setFilterDriverId] = useState<string>('ALL');
    const [filterStatus, setFilterStatus] = useState<string>('ALL');
    const [dialogOpen, setDialogOpen] = useState(false);
    const [saving, setSaving] = useState(false);
    const [actingId, setActingId] = useState<string | null>(null);

    const todayStr = new Date().toISOString().slice(0, 10);
    const [driverId, setDriverId] = useState(drivers[0]?.id || '');
    const [bookingId, setBookingId] = useState('');
    const [periodStart, setPeriodStart] = useState(todayStr);
    const [periodEnd, setPeriodEnd] = useState(todayStr);
    const [tripDays, setTripDays] = useState('1');
    const [nightHalts, setNightHalts] = useState('0');
    const [dailyBattaRate, setDailyBattaRate] = useState('2500');
    const [nightHaltRate, setNightHaltRate] = useState('1500');
    const [commissionAmount, setCommissionAmount] = useState('0');
    const [extraAllowance, setExtraAllowance] = useState('0');
    const [advanceDeducted, setAdvanceDeducted] = useState('0');
    const [notes, setNotes] = useState('');

    const handleBookingSelect = (selectedBookingId: string) => {
        setBookingId(selectedBookingId);
        const match = recentBookings.find((b) => b.id === selectedBookingId);
        if (!match) return;
        if (match.driverId) setDriverId(match.driverId);
        const start = new Date(match.startDate);
        const end = match.endDate ? new Date(match.endDate) : start;
        setPeriodStart(start.toISOString().slice(0, 10));
        setPeriodEnd(end.toISOString().slice(0, 10));
        const diffDays = Math.max(1, Math.round((end.getTime() - start.getTime()) / 86_400_000) + 1);
        setTripDays(String(diffDays));
        setNightHalts(String(Math.max(0, diffDays - 1)));
    };

    const previewGross = useMemo(() => {
        const d = Math.max(1, Number(tripDays) || 1);
        const n = Math.max(0, Number(nightHalts) || 0);
        const dr = Math.max(0, Number(dailyBattaRate) || 0);
        const nr = Math.max(0, Number(nightHaltRate) || 0);
        const c = Math.max(0, Number(commissionAmount) || 0);
        const e = Math.max(0, Number(extraAllowance) || 0);
        return d * dr + n * nr + c + e;
    }, [tripDays, nightHalts, dailyBattaRate, nightHaltRate, commissionAmount, extraAllowance]);

    const previewNet = Math.max(0, previewGross - Math.max(0, Number(advanceDeducted) || 0));

    const filtered = useMemo(() => {
        return settlements.filter((s) => {
            if (filterDriverId !== 'ALL' && s.driverId !== filterDriverId) return false;
            if (filterStatus !== 'ALL' && s.status !== filterStatus) return false;
            return true;
        });
    }, [settlements, filterDriverId, filterStatus]);

    const totals = useMemo(() => {
        return filtered.reduce(
            (acc, s) => {
                if (s.status === 'PAID') acc.paid += s.netPayable;
                else acc.pending += s.netPayable;
                acc.gross += s.grossAmount;
                return acc;
            },
            { pending: 0, paid: 0, gross: 0 }
        );
    }, [filtered]);

    const handleCreate = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!driverId) {
            notify.error('Please select a driver');
            return;
        }
        setSaving(true);
        try {
            const res = await fetch('/api/settlements', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    driverId,
                    bookingId: bookingId || undefined,
                    periodStart,
                    periodEnd,
                    tripDays: Number(tripDays) || 1,
                    nightHalts: Number(nightHalts) || 0,
                    dailyBattaRate: Number(dailyBattaRate) || 0,
                    nightHaltRate: Number(nightHaltRate) || 0,
                    commissionAmount: Number(commissionAmount) || 0,
                    extraAllowance: Number(extraAllowance) || 0,
                    advanceDeducted: Number(advanceDeducted) || 0,
                    notes: notes || undefined,
                }),
            });
            const json = await res.json();
            if (!res.ok || !json.success) {
                notify.error(json.error || 'Failed to save settlement');
                return;
            }
            notify.success('Driver settlement recorded');
            setDialogOpen(false);
            setBookingId('');
            setNotes('');
            router.refresh();
        } catch {
            notify.error('Network error while saving settlement');
        } finally {
            setSaving(false);
        }
    };

    const handleMarkPaid = async (id: string, method: 'CASH' | 'BANK_TRANSFER') => {
        setActingId(id);
        try {
            const res = await fetch(`/api/settlements/${id}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ paymentMethod: method }),
            });
            const json = await res.json();
            if (!res.ok || !json.success) {
                notify.error(json.error || 'Failed to mark settlement paid');
                return;
            }
            notify.success(`Settlement marked paid via ${method.replace('_', ' ')}`);
            router.refresh();
        } catch {
            notify.error('Failed to update settlement');
        } finally {
            setActingId(null);
        }
    };

    const handleDelete = async (id: string) => {
        setActingId(id);
        try {
            const res = await fetch(`/api/settlements/${id}`, { method: 'DELETE' });
            const json = await res.json();
            if (!res.ok || !json.success) {
                notify.error(json.error || 'Failed to delete settlement');
                return;
            }
            notify.success('Pending settlement deleted');
            router.refresh();
        } catch {
            notify.error('Failed to delete settlement');
        } finally {
            setActingId(null);
        }
    };

    return (
        <div className="space-y-6">
            <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3 print:hidden">
                <div>
                    <h1 className="text-2xl sm:text-3xl font-bold tracking-tight flex items-center gap-2">
                        <Wallet className="h-7 w-7 text-primary" /> Driver Batta &amp; Settlements
                    </h1>
                    <p className="text-muted-foreground text-sm">
                        Calculate daily batta, night halts, trip commissions, and advances for {companyName}
                    </p>
                </div>

                <div className="flex items-center gap-2">
                    <Button variant="outline" size="sm" onClick={() => window.print()} className="gap-1.5">
                        <Printer className="h-4 w-4" /> Print Sheet
                    </Button>
                    <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
                        <DialogTrigger asChild>
                            <Button size="sm" className="gap-1.5">
                                <Plus className="h-4 w-4" /> New Settlement
                            </Button>
                        </DialogTrigger>
                        <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
                            <DialogHeader>
                                <DialogTitle>Record Driver Batta &amp; Allowance</DialogTitle>
                                <DialogDescription>
                                    Link a tour booking to auto-fill days &amp; night halts, or enter a custom period.
                                </DialogDescription>
                            </DialogHeader>
                            <form onSubmit={handleCreate} className="space-y-4">
                                <div className="space-y-1.5">
                                    <label className="text-xs font-semibold uppercase text-muted-foreground">Link Booking (Optional)</label>
                                    <select
                                        value={bookingId}
                                        onChange={(e) => handleBookingSelect(e.target.value)}
                                        className="w-full h-9 rounded-md border bg-background px-3 text-sm"
                                    >
                                        <option value="">-- Custom Period / Manual Entry --</option>
                                        {recentBookings.map((b) => (
                                            <option key={b.id} value={b.id}>
                                                {b.vehicleNo} - {b.customerName} ({formatAppDate(b.startDate)})
                                            </option>
                                        ))}
                                    </select>
                                </div>

                                <div className="space-y-1.5">
                                    <label className="text-xs font-semibold uppercase text-muted-foreground">Driver *</label>
                                    <select
                                        value={driverId}
                                        onChange={(e) => setDriverId(e.target.value)}
                                        className="w-full h-9 rounded-md border bg-background px-3 text-sm"
                                        required
                                    >
                                        <option value="">Select Driver</option>
                                        {drivers.map((d) => (
                                            <option key={d.id} value={d.id}>
                                                {d.name} ({d.email})
                                            </option>
                                        ))}
                                    </select>
                                </div>

                                <div className="grid grid-cols-2 gap-3">
                                    <div className="space-y-1">
                                        <label className="text-xs font-medium">Period Start</label>
                                        <Input type="date" value={periodStart} onChange={(e) => setPeriodStart(e.target.value)} required />
                                    </div>
                                    <div className="space-y-1">
                                        <label className="text-xs font-medium">Period End</label>
                                        <Input type="date" value={periodEnd} onChange={(e) => setPeriodEnd(e.target.value)} required />
                                    </div>
                                </div>

                                <div className="grid grid-cols-2 gap-3">
                                    <div className="space-y-1">
                                        <label className="text-xs font-medium">Trip Days</label>
                                        <Input type="number" min={1} value={tripDays} onChange={(e) => setTripDays(e.target.value)} required />
                                    </div>
                                    <div className="space-y-1">
                                        <label className="text-xs font-medium">Daily Batta Rate ({currency})</label>
                                        <Input type="number" min={0} step="0.01" value={dailyBattaRate} onChange={(e) => setDailyBattaRate(e.target.value)} />
                                    </div>
                                    <div className="space-y-1">
                                        <label className="text-xs font-medium">Night Halts</label>
                                        <Input type="number" min={0} value={nightHalts} onChange={(e) => setNightHalts(e.target.value)} />
                                    </div>
                                    <div className="space-y-1">
                                        <label className="text-xs font-medium">Night Halt Rate ({currency})</label>
                                        <Input type="number" min={0} step="0.01" value={nightHaltRate} onChange={(e) => setNightHaltRate(e.target.value)} />
                                    </div>
                                    <div className="space-y-1">
                                        <label className="text-xs font-medium">Commission ({currency})</label>
                                        <Input type="number" min={0} step="0.01" value={commissionAmount} onChange={(e) => setCommissionAmount(e.target.value)} />
                                    </div>
                                    <div className="space-y-1">
                                        <label className="text-xs font-medium">Extra Allowance ({currency})</label>
                                        <Input type="number" min={0} step="0.01" value={extraAllowance} onChange={(e) => setExtraAllowance(e.target.value)} />
                                    </div>
                                </div>

                                <div className="space-y-1">
                                    <label className="text-xs font-medium">Advance Deducted ({currency})</label>
                                    <Input type="number" min={0} step="0.01" value={advanceDeducted} onChange={(e) => setAdvanceDeducted(e.target.value)} />
                                </div>

                                <div className="space-y-1">
                                    <label className="text-xs font-medium">Notes (Optional)</label>
                                    <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="e.g. Ella-Yala 4D tour batta & night halts" />
                                </div>

                                <div className="p-3 rounded-lg bg-muted/40 border flex items-center justify-between text-sm">
                                    <div>
                                        <p className="text-xs text-muted-foreground">Gross Allowance</p>
                                        <p className="font-semibold">{formatCurrency(previewGross, currency)}</p>
                                    </div>
                                    <div className="text-right">
                                        <p className="text-xs text-muted-foreground">Net Payable</p>
                                        <p className="text-lg font-bold text-primary">{formatCurrency(previewNet, currency)}</p>
                                    </div>
                                </div>

                                <DialogFooter>
                                    <Button type="button" variant="ghost" onClick={() => setDialogOpen(false)}>Cancel</Button>
                                    <Button type="submit" disabled={saving}>
                                        {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                                        Save Settlement
                                    </Button>
                                </DialogFooter>
                            </form>
                        </DialogContent>
                    </Dialog>
                </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <Card>
                    <CardHeader className="pb-2">
                        <CardDescription>Pending Driver Payouts</CardDescription>
                        <CardTitle className="text-2xl text-amber-600">{formatCurrency(totals.pending, currency)}</CardTitle>
                    </CardHeader>
                </Card>
                <Card>
                    <CardHeader className="pb-2">
                        <CardDescription>Total Settled (Paid)</CardDescription>
                        <CardTitle className="text-2xl text-emerald-600">{formatCurrency(totals.paid, currency)}</CardTitle>
                    </CardHeader>
                </Card>
                <Card>
                    <CardHeader className="pb-2">
                        <CardDescription>Gross Allowances Listed</CardDescription>
                        <CardTitle className="text-2xl">{formatCurrency(totals.gross, currency)}</CardTitle>
                    </CardHeader>
                </Card>
            </div>

            <Card>
                <CardHeader className="pb-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div>
                        <CardTitle className="text-lg">Settlement Ledger</CardTitle>
                        <CardDescription>{filtered.length} settlement record(s)</CardDescription>
                    </div>
                    <div className="flex gap-2 flex-wrap print:hidden">
                        <select
                            value={filterDriverId}
                            onChange={(e) => setFilterDriverId(e.target.value)}
                            className="h-9 rounded-md border bg-background px-3 text-xs"
                        >
                            <option value="ALL">All Drivers</option>
                            {drivers.map((d) => (
                                <option key={d.id} value={d.id}>{d.name}</option>
                            ))}
                        </select>
                        <select
                            value={filterStatus}
                            onChange={(e) => setFilterStatus(e.target.value)}
                            className="h-9 rounded-md border bg-background px-3 text-xs"
                        >
                            <option value="ALL">All Statuses</option>
                            <option value="PENDING">Pending</option>
                            <option value="PAID">Paid</option>
                        </select>
                    </div>
                </CardHeader>
                <CardContent>
                    <div className="overflow-x-auto">
                        <Table>
                            <TableHeader>
                                <TableRow>
                                    <TableHead>Driver</TableHead>
                                    <TableHead>Period / Trip</TableHead>
                                    <TableHead>Days / Halts</TableHead>
                                    <TableHead>Gross</TableHead>
                                    <TableHead>Advance</TableHead>
                                    <TableHead>Net Payable</TableHead>
                                    <TableHead>Status</TableHead>
                                    <TableHead className="text-right print:hidden">Actions</TableHead>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {filtered.length === 0 ? (
                                    <TableRow>
                                        <TableCell colSpan={8} className="text-center text-muted-foreground py-8">
                                            No driver settlements found for this filter.
                                        </TableCell>
                                    </TableRow>
                                ) : (
                                    filtered.map((s) => (
                                        <TableRow key={s.id}>
                                            <TableCell>
                                                <div className="font-medium">{s.driverName}</div>
                                                <div className="text-xs text-muted-foreground">{s.driverEmail}</div>
                                            </TableCell>
                                            <TableCell className="text-xs">
                                                <div>{formatAppDate(s.periodStart)} &ndash; {formatAppDate(s.periodEnd)}</div>
                                                {s.bookingCustomer && (
                                                    <div className="text-muted-foreground">
                                                        {s.bookingVehicleNo} &bull; {s.bookingCustomer}
                                                    </div>
                                                )}
                                                {s.notes && <div className="text-muted-foreground italic">{s.notes}</div>}
                                            </TableCell>
                                            <TableCell className="text-xs">
                                                <div>{s.tripDays}d &times; {formatCurrency(s.dailyBattaRate, currency)}</div>
                                                <div>{s.nightHalts} halts &times; {formatCurrency(s.nightHaltRate, currency)}</div>
                                                {(s.commissionAmount > 0 || s.extraAllowance > 0) && (
                                                    <div className="text-muted-foreground">
                                                        +{formatCurrency(s.commissionAmount + s.extraAllowance, currency)} bonus
                                                    </div>
                                                )}
                                            </TableCell>
                                            <TableCell>{formatCurrency(s.grossAmount, currency)}</TableCell>
                                            <TableCell className="text-rose-600">
                                                -{formatCurrency(s.advanceDeducted, currency)}
                                            </TableCell>
                                            <TableCell className="font-bold">{formatCurrency(s.netPayable, currency)}</TableCell>
                                            <TableCell>
                                                {s.status === 'PAID' ? (
                                                    <Badge variant="outline" className="bg-emerald-500/10 text-emerald-600 border-emerald-500/30 gap-1">
                                                        <CheckCircle2 className="h-3 w-3" />
                                                        PAID {s.paymentMethod ? `(${s.paymentMethod.replace('_', ' ')})` : ''}
                                                    </Badge>
                                                ) : (
                                                    <Badge variant="outline" className="bg-amber-500/10 text-amber-600 border-amber-500/30 gap-1">
                                                        <Clock className="h-3 w-3" />
                                                        PENDING
                                                    </Badge>
                                                )}
                                            </TableCell>
                                            <TableCell className="text-right print:hidden">
                                                {s.status === 'PENDING' && (
                                                    <div className="flex justify-end gap-1.5">
                                                        <Button
                                                            size="sm"
                                                            variant="outline"
                                                            disabled={actingId === s.id}
                                                            onClick={() => handleMarkPaid(s.id, 'CASH')}
                                                            className="h-7 text-xs gap-1"
                                                        >
                                                            <Banknote className="h-3 w-3" /> Cash
                                                        </Button>
                                                        <Button
                                                            size="sm"
                                                            variant="outline"
                                                            disabled={actingId === s.id}
                                                            onClick={() => handleMarkPaid(s.id, 'BANK_TRANSFER')}
                                                            className="h-7 text-xs"
                                                        >
                                                            Bank
                                                        </Button>
                                                        <Button
                                                            size="sm"
                                                            variant="ghost"
                                                            disabled={actingId === s.id}
                                                            onClick={() => handleDelete(s.id)}
                                                            className="h-7 w-7 p-0 text-destructive"
                                                        >
                                                            <Trash2 className="h-3.5 w-3.5" />
                                                        </Button>
                                                    </div>
                                                )}
                                            </TableCell>
                                        </TableRow>
                                    ))
                                )}
                            </TableBody>
                        </Table>
                    </div>
                </CardContent>
            </Card>
        </div>
    );
}
