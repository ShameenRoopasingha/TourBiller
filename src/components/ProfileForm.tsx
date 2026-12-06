'use client';

import { useState, useEffect, useCallback } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { PasswordInput } from '@/components/ui/password-input';
import { Card, CardContent, CardDescription, CardHeader, CardTitle, CardFooter } from '@/components/ui/card';
import { Loader2, Save, KeyRound, LogOut, MonitorSmartphone, Trash2 } from 'lucide-react';
import { useSession, signOut } from 'next-auth/react';
import { notify } from '@/lib/notifications';
import { SignOutButton } from '@/components/SignOutButton';
import { useUnsavedChanges } from '@/hooks/useUnsavedChanges';

interface ActiveSessionItem {
    id: string;
    clientType: string;
    deviceLabel: string;
    lastActiveAt: string;
    expiresAt: string;
    isCurrent: boolean;
}

function clearClientStorageForLogout() {
    try {
        sessionStorage.clear();
        const preservedTheme = localStorage.getItem('theme');
        localStorage.clear();
        if (preservedTheme) localStorage.setItem('theme', preservedTheme);
    } catch {
        // ignore storage restrictions
    }
}

interface ProfileFormProps {
    user: {
        id: string;
        name: string;
        email: string;
        role: string;
    };
}

export default function ProfileForm({ user }: ProfileFormProps) {
    const { update } = useSession();

    const [savedName, setSavedName] = useState(user.name);
    const [savedEmail, setSavedEmail] = useState(user.email);
    const [name, setName] = useState(user.name);
    const [email, setEmail] = useState(user.email);
    const [profileCurrentPassword, setProfileCurrentPassword] = useState('');
    const [updatingProfile, setUpdatingProfile] = useState(false);
    const [profileSuccess, setProfileSuccess] = useState('');
    const [profileError, setProfileError] = useState('');

    const [currentPassword, setCurrentPassword] = useState('');
    const [newPassword, setNewPassword] = useState('');
    const [confirmPassword, setConfirmPassword] = useState('');
    const [updatingPassword, setUpdatingPassword] = useState(false);
    const [passwordSuccess, setPasswordSuccess] = useState('');
    const [passwordError, setPasswordError] = useState('');

    const [sessions, setSessions] = useState<ActiveSessionItem[]>([]);
    const [loadingSessions, setLoadingSessions] = useState(true);
    const [revokingSessions, setRevokingSessions] = useState(false);

    const isEmailChanged = email.trim().toLowerCase() !== savedEmail.trim().toLowerCase();

    const fetchActiveSessions = useCallback(async () => {
        try {
            const res = await fetch('/api/profile/sessions');
            const data = await res.json();
            if (res.ok && data.success && Array.isArray(data.sessions)) {
                setSessions(data.sessions);
            }
        } catch {
            // ignore transient load failures
        } finally {
            setLoadingSessions(false);
        }
    }, []);

    useEffect(() => {
        let active = true;
        fetch('/api/profile/sessions')
            .then((res) => res.json())
            .then((data) => {
                if (active && data?.success && Array.isArray(data.sessions)) {
                    setSessions(data.sessions);
                }
            })
            .catch(() => {})
            .finally(() => {
                if (active) setLoadingSessions(false);
            });
        return () => {
            active = false;
        };
    }, []);

    const handleRevokeSession = async (sessionId?: string, revokeAllOthers = false) => {
        setRevokingSessions(true);
        try {
            const res = await fetch('/api/profile/sessions', {
                method: 'DELETE',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(revokeAllOthers ? { revokeAllOthers: true } : { sessionId }),
            });
            const data = await res.json();
            if (res.ok && data.success) {
                notify.success(revokeAllOthers ? 'All other active sessions terminated.' : 'Session terminated.');
                await fetchActiveSessions();
            } else {
                notify.error(data.error || 'Failed to revoke session.');
            }
        } catch {
            notify.error('Failed to revoke session.');
        } finally {
            setRevokingSessions(false);
        }
    };

    const saveProfileChanges = async (): Promise<boolean> => {
        setProfileError('');
        setProfileSuccess('');

        if (isEmailChanged && !profileCurrentPassword) {
            const msg = 'Current password is required to change your email address.';
            setProfileError(msg);
            notify.error(msg);
            return false;
        }

        setUpdatingProfile(true);

        const formData = new FormData();
        formData.set('name', name);
        formData.set('email', email);
        if (isEmailChanged) {
            formData.set('currentPassword', profileCurrentPassword);
        }

        try {
            const response = await fetch('/api/profile', { method: 'PUT', body: formData });
            const result = await response.json();

            if (response.ok && result.success) {
                notify.success('Profile updated successfully');
                setProfileSuccess('Profile updated successfully.');
                const wasEmailChanged = isEmailChanged;
                setSavedName(name);
                setSavedEmail(email);
                setProfileCurrentPassword('');
                if (wasEmailChanged) {
                    clearClientStorageForLogout();
                    await signOut({ callbackUrl: '/login?updated=1' });
                    return true;
                }
                await update({ name, email });
                return true;
            } else {
                const message = result.error || 'Failed to update profile.';
                notify.error(message);
                setProfileError(message);
                return false;
            }
        } catch (error) {
            console.error('Error updating profile:', error);
            const message = 'Failed to update profile. Please try again.';
            notify.error(message);
            setProfileError(message);
            return false;
        } finally {
            setUpdatingProfile(false);
        }
    };

    const handleUpdateProfile = async (e: React.FormEvent) => {
        e.preventDefault();
        await saveProfileChanges();
    };

    const handleUpdatePassword = async (e: React.FormEvent) => {
        e.preventDefault();
        setPasswordError('');
        setPasswordSuccess('');

        if (newPassword !== confirmPassword) {
            setPasswordError('New passwords do not match.');
            return;
        }

        if (newPassword.length < 8 || newPassword.length > 72) {
            setPasswordError('New password must be between 8 and 72 characters.');
            return;
        }

        setUpdatingPassword(true);

        const formData = new FormData();
        formData.set('currentPassword', currentPassword);
        formData.set('newPassword', newPassword);

        try {
            const response = await fetch('/api/profile/password', { method: 'PUT', body: formData });
            const result = await response.json();

            if (response.ok && result.success) {
                notify.success('Password updated. Please sign in again.');
                setPasswordSuccess('Password updated successfully. Redirecting to sign in...');
                setCurrentPassword('');
                setNewPassword('');
                setConfirmPassword('');
                clearClientStorageForLogout();
                await signOut({ callbackUrl: '/login?passwordUpdated=1' });
            } else {
                const message = result.error || 'Failed to update password.';
                notify.error(message);
                setPasswordError(message);
            }
        } catch (error) {
            console.error('Error updating password:', error);
            const message = 'Failed to update password. Please try again.';
            notify.error(message);
            setPasswordError(message);
        } finally {
            setUpdatingPassword(false);
        }
    };

    const isProfileDirty = name !== savedName || email !== savedEmail;
    const isPasswordDirty = currentPassword.length > 0 || newPassword.length > 0 || confirmPassword.length > 0;

    useUnsavedChanges(isProfileDirty || isPasswordDirty, {
        title: 'Discard Profile Changes?',
        description: 'You have unsaved account updates. Do you want to discard them before leaving?',
        onSave: isProfileDirty && !isPasswordDirty ? saveProfileChanges : undefined,
    });

    return (
        <div className="space-y-6">
            <Card>
                <CardHeader>
                    <CardTitle>Personal Information</CardTitle>
                    <CardDescription>Update your name and email address.</CardDescription>
                </CardHeader>
                <CardContent>
                    <form id="profile-form" onSubmit={handleUpdateProfile} className="space-y-4">
                        {profileError && (
                            <div className="p-3 bg-destructive/10 text-destructive text-sm rounded-md border border-destructive/20">
                                {profileError}
                            </div>
                        )}
                        {profileSuccess && (
                            <div className="p-3 bg-green-500/10 text-green-600 dark:text-green-400 text-sm rounded-md border border-green-500/20">
                                {profileSuccess}
                            </div>
                        )}
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            <div className="space-y-2">
                                <label className="text-sm font-medium">Name</label>
                                <Input 
                                    value={name} 
                                    onChange={(e) => setName(e.target.value)} 
                                    required 
                                />
                            </div>
                            <div className="space-y-2">
                                <label className="text-sm font-medium">Email</label>
                                <Input 
                                    type="email" 
                                    value={email} 
                                    onChange={(e) => setEmail(e.target.value)} 
                                    required 
                                />
                            </div>
                            <div className="space-y-2">
                                <label className="text-sm font-medium">Role</label>
                                <Input value={user.role} disabled className="bg-muted" />
                            </div>
                            {isEmailChanged && (
                                <div className="space-y-2">
                                    <label className="text-sm font-medium">
                                        Current Password <span className="text-destructive">*</span>
                                    </label>
                                    <PasswordInput
                                        value={profileCurrentPassword}
                                        onChange={(e) => setProfileCurrentPassword(e.target.value)}
                                        placeholder="Required to confirm email change"
                                        required
                                    />
                                </div>
                            )}
                        </div>
                    </form>
                </CardContent>
                <CardFooter className="border-t bg-muted/50 px-6 py-4 flex justify-end">
                    <Button form="profile-form" type="submit" disabled={updatingProfile}>
                        {updatingProfile ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />}
                        Save Changes
                    </Button>
                </CardFooter>
            </Card>

            <Card>
                <CardHeader>
                    <CardTitle>Change Password</CardTitle>
                    <CardDescription>Ensure your account is securely protected.</CardDescription>
                </CardHeader>
                <CardContent>
                    <form id="password-form" onSubmit={handleUpdatePassword} className="space-y-4">
                        {passwordError && (
                            <div className="p-3 bg-destructive/10 text-destructive text-sm rounded-md border border-destructive/20">
                                {passwordError}
                            </div>
                        )}
                        {passwordSuccess && (
                            <div className="p-3 bg-green-500/10 text-green-600 dark:text-green-400 text-sm rounded-md border border-green-500/20">
                                {passwordSuccess}
                            </div>
                        )}
                        <div className="space-y-4 max-w-md">
                            <div className="space-y-2">
                                <label className="text-sm font-medium">Current Password</label>
                                <PasswordInput 
                                    value={currentPassword} 
                                    onChange={(e) => setCurrentPassword(e.target.value)} 
                                    required 
                                />
                            </div>
                            <div className="space-y-2">
                                <label className="text-sm font-medium">New Password</label>
                                <PasswordInput 
                                    value={newPassword} 
                                    onChange={(e) => setNewPassword(e.target.value)} 
                                    required 
                                    minLength={8}
                                    maxLength={72}
                                />
                            </div>
                            <div className="space-y-2">
                                <label className="text-sm font-medium">Confirm New Password</label>
                                <PasswordInput 
                                    value={confirmPassword} 
                                    onChange={(e) => setConfirmPassword(e.target.value)} 
                                    required 
                                    minLength={8}
                                    maxLength={72}
                                />
                            </div>
                        </div>
                    </form>
                </CardContent>
                <CardFooter className="border-t bg-muted/50 px-6 py-4 flex justify-end">
                    <Button form="password-form" type="submit" variant="secondary" disabled={updatingPassword}>
                        {updatingPassword ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <KeyRound className="mr-2 h-4 w-4" />}
                        Update Password
                    </Button>
                </CardFooter>
            </Card>

            {/* Active Sessions Management Card (ASVS 7.5.2) */}
            <Card>
                <CardHeader className="flex flex-row items-center justify-between gap-4">
                    <div>
                        <CardTitle className="flex items-center gap-2">
                            <MonitorSmartphone className="h-5 w-5 text-primary" /> Active Sessions
                        </CardTitle>
                        <CardDescription>
                            Inspect signed-in web and mobile sessions and terminate any unrecognized session.
                        </CardDescription>
                    </div>
                    {sessions.some((s) => !s.isCurrent) && (
                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={revokingSessions}
                            onClick={() => handleRevokeSession(undefined, true)}
                        >
                            Sign Out Other Sessions
                        </Button>
                    )}
                </CardHeader>
                <CardContent>
                    {loadingSessions ? (
                        <div className="text-sm text-muted-foreground flex items-center gap-2">
                            <Loader2 className="h-4 w-4 animate-spin" /> Loading active sessions...
                        </div>
                    ) : sessions.length === 0 ? (
                        <div className="text-sm text-muted-foreground">No tracked active sessions recorded.</div>
                    ) : (
                        <div className="space-y-2">
                            {sessions.map((s) => (
                                <div
                                    key={s.id}
                                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border px-3 py-2.5 text-sm"
                                >
                                    <div>
                                        <div className="font-medium flex items-center gap-2">
                                            <span>{s.deviceLabel}</span>
                                            <span className="text-[10px] uppercase tracking-wider px-1.5 py-0.5 rounded bg-muted text-muted-foreground">
                                                {s.clientType}
                                            </span>
                                            {s.isCurrent && (
                                                <span className="text-[10px] uppercase tracking-wider px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
                                                    Current
                                                </span>
                                            )}
                                        </div>
                                        <div className="text-xs text-muted-foreground mt-0.5">
                                            Last active: {new Date(s.lastActiveAt).toLocaleString()}
                                        </div>
                                    </div>
                                    {!s.isCurrent && (
                                        <Button
                                            type="button"
                                            variant="ghost"
                                            size="sm"
                                            className="text-destructive hover:text-destructive"
                                            disabled={revokingSessions}
                                            onClick={() => handleRevokeSession(s.id, false)}
                                        >
                                            <Trash2 className="h-3.5 w-3.5 mr-1" /> Revoke
                                        </Button>
                                    )}
                                </div>
                            ))}
                        </div>
                    )}
                </CardContent>
            </Card>

            {/* Account Session & Sign Out Card */}
            <Card className="border-red-200/80 dark:border-red-950/60 bg-red-50/20 dark:bg-red-950/10">
                <CardHeader>
                    <CardTitle className="text-red-700 dark:text-red-400 flex items-center gap-2">
                        <LogOut className="h-5 w-5" /> Account Session & Sign Out
                    </CardTitle>
                    <CardDescription>
                        Sign out of your active session on this device. You will need your login credentials to sign back in.
                    </CardDescription>
                </CardHeader>
                <CardFooter className="border-t border-red-200/60 dark:border-red-900/30 px-6 py-4 flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3 bg-muted/20">
                    <div className="text-xs text-muted-foreground">
                        Currently signed in as <span className="font-semibold text-foreground">{user.email}</span> ({user.role})
                    </div>
                    <SignOutButton 
                        showLabel 
                        className="w-full sm:w-auto h-9 px-4 rounded-lg bg-red-600 hover:bg-red-700 text-white border-transparent font-medium shadow-xs" 
                    />
                </CardFooter>
            </Card>
        </div>
    );
}
