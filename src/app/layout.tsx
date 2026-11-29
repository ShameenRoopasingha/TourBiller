import type { Metadata, Viewport } from 'next'
import { Orbitron, Space_Grotesk, Inter, JetBrains_Mono, Plus_Jakarta_Sans, Montserrat } from 'next/font/google'
import './globals.css'
import Image from 'next/image'
import { cookies, headers } from 'next/headers'
import { Sidebar } from '@/components/Sidebar'
import { SidebarProvider, SidebarInset, SidebarTrigger } from '@/components/ui/sidebar'
import { ThemeProvider } from '@/components/ThemeProvider'
import { UnsavedChangesProvider } from '@/components/UnsavedChangesProvider'
import { SessionProvider } from '@/components/SessionProvider'
import { cachedAuth } from '@/lib/auth'
import { getCompanySubscriptionStatus } from '@/lib/subscription'
import { PageTransition } from '@/components/PageTransition'
import { NotificationBell } from '@/components/NotificationBell'
import { RefreshButton } from '@/components/RefreshButton'
import { ToastProvider } from '@/components/ToastProvider'
import { ArcSpinnerNavbar } from '@/components/ArcSpinnerNavbar'
import { SignOutButton } from '@/components/SignOutButton'
import { AmbientAtmosphere } from '@/components/layout/ambient-atmosphere'
import { ThemeSwitcher } from '@/components/layout/theme-switcher'
import ChatAssistant from '@/components/ChatAssistant'
import { EmergencyDispatchBanner } from '@/components/EmergencyDispatchBanner'
import { WorkstationGuard } from '@/components/WorkstationGuard'

const orbitron = Orbitron({
  subsets: ['latin'],
  variable: '--font-heading',
  display: 'swap',
  weight: ['400', '500', '600', '700', '800', '900'],
})

const spaceGrotesk = Space_Grotesk({
  subsets: ['latin'],
  variable: '--font-subheading',
  display: 'swap',
  weight: ['300', '400', '500', '600', '700'],
})

const inter = Inter({
  subsets: ['latin'],
  variable: '--font-body',
  display: 'swap',
})

const jetbrainsMono = JetBrains_Mono({
  subsets: ['latin'],
  variable: '--font-mono',
  display: 'swap',
  weight: ['400', '500', '600', '700'],
})

const plusJakartaSans = Plus_Jakarta_Sans({
  subsets: ['latin'],
  variable: '--font-plus-jakarta',
  display: 'swap',
  weight: ['600', '700', '800'],
})

const montserrat = Montserrat({
  subsets: ['latin'],
  variable: '--font-montserrat',
  display: 'swap',
  weight: ['700', '900'],
})

export const metadata: Metadata = {
  title: 'Vigil Tour Management Platform',
  description: 'The professional solution for vehicle hire billing and travel management. Automate invoices, manage bookings, and streamline your operations with VIGIL.',
}

export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#FBF9F5' },
    { media: '(prefers-color-scheme: dark)', color: '#0d0d0d' },
  ],
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
}

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode
}) {
  const [session, cookieStore, headerStore] = await Promise.all([
    cachedAuth(),
    cookies(),
    headers(),
  ]);
  const nonce = headerStore.get('x-nonce') || undefined;
  const defaultOpen = cookieStore.get('sidebar_state')?.value !== 'false';
  const sessionCompanyId = (session?.user as { companyId?: string } | undefined)?.companyId;
  const subStatus = sessionCompanyId ? await getCompanySubscriptionStatus(sessionCompanyId) : null;
  const lockedPaths: Record<string, string> =
    subStatus && subStatus.enforcementActive
      ? {
          ...(!subStatus.active || !subStatus.entitlements.features.liveGpsRadar
            ? { '/live-tracking': 'PRO' }
            : {}),
          ...(!subStatus.active || !subStatus.entitlements.features.itineraryRouting
            ? { '/tour-schedules': 'PRO' }
            : {}),
        }
      : {};

  return (
    <html
      lang="en-GB"
      className={`${orbitron.variable} ${spaceGrotesk.variable} ${inter.variable} ${jetbrainsMono.variable} ${plusJakartaSans.variable} ${montserrat.variable}`}
      suppressHydrationWarning
    >
      <body
        className={`${orbitron.variable} ${spaceGrotesk.variable} ${inter.variable} ${jetbrainsMono.variable} ${plusJakartaSans.variable} ${montserrat.variable} ${inter.className} font-sans antialiased`}
        suppressHydrationWarning
      >
        <ThemeProvider attribute="class" defaultTheme="system" enableSystem disableTransitionOnChange={false} nonce={nonce}>
          <UnsavedChangesProvider>
            <AmbientAtmosphere />
          {session ? (
            <SessionProvider>
              <SidebarProvider defaultOpen={defaultOpen}>
                <div className="flex min-h-screen bg-background relative selection:bg-primary selection:text-primary-foreground w-full">
                  <div className="print:hidden z-40 shrink-0">
                    <Sidebar
                      userRole={(session.user as { role?: string })?.role}
                      userName={session.user?.name || 'User'}
                      lockedPaths={lockedPaths}
                    />
                  </div>

                  <SidebarInset className="flex flex-1 min-w-0 flex-col bg-transparent relative">
                    <EmergencyDispatchBanner />
                    {/* Global Topbar */}
                    <header className="flex h-auto md:h-16 shrink-0 items-center justify-between gap-2 border-b border-border/60 px-4 md:px-6 print:hidden backdrop-blur-md bg-background/80 z-30 sticky top-0 pt-notch-safe pb-2.5 md:pt-0 md:pb-0">
                      <div className="flex items-center gap-2">
                        {/* Mobile Only Logo */}
                        <div className="md:hidden flex items-center gap-2">
                          <Image src="/logo-icon.png" alt="VIGIL" width={28} height={28} className="h-7 w-auto drop-shadow-sm object-contain" priority />
                          <div className="flex flex-col justify-center">
                            <span className="font-heading font-black text-xl tracking-[0.16em] leading-none text-foreground pb-0.5 pl-[0.16em]">VIGIL</span>
                          </div>
                        </div>
                        {/* Desktop trigger for collapsing sidebar */}
                        <div className="hidden md:block">
                          <SidebarTrigger className="-ml-1 hover:bg-muted/80 text-muted-foreground hover:text-foreground" />
                        </div>
                      </div>
                      
                      {/* Top Right Actions */}
                      <div className="flex items-center gap-2">
                         <RefreshButton />
                         <NotificationBell />
                         <ThemeSwitcher />
                         <ArcSpinnerNavbar />
                         <div className="hidden md:flex items-center pl-1 border-l border-border/60 ml-0.5">
                            <SignOutButton />
                         </div>
                      </div>
                    </header>

                    <main className="flex-1 min-w-0 w-full p-2 sm:p-4 md:p-8 bg-background/40 backdrop-blur-[2px] z-10 print:p-0 print:bg-white">
                      <PageTransition>{children}</PageTransition>
                    </main>
                  </SidebarInset>
                  
                  {/* AI Assistant Chat UI (Admin/Owner only) */}
                  {(session.user as { role?: string })?.role === 'ADMIN' || (session.user as { role?: string })?.role === 'OWNER' ? (
                    <div className="print:hidden">
                      <WorkstationGuard
                        deviceId={(session.user as { deviceId?: string })?.deviceId}
                        isAdminOrOwner={true}
                      />
                      <ChatAssistant />
                    </div>
                  ) : null}
                </div>
              </SidebarProvider>
            </SessionProvider>
          ) : (
            <div className="relative z-10 min-h-screen">
              {children}
            </div>
          )}
          <ToastProvider />
          </UnsavedChangesProvider>
        </ThemeProvider>
      </body>
    </html>
  )
}
