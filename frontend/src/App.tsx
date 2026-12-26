import { FormSaveDock } from './FormSaveActions';
import { Brand } from './Brand';
import { Login } from './Login';
import { LogoutDialog } from './LogoutDialog';
import { localizeText, t } from './i18n';
import { requestKey } from './request-key';
import { useInterfaceLanguage } from './LanguageControl';
import type { DataAction, SessionLaunchOptions } from './api';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { AccessProvider, can, roleLabel } from './permissions';
import { sectionPermission } from './admin-navigation';
import { api, ApiError, type AppConfig, type DeviceSession, type Host, type Profile, type SessionEndReason, type User, type NavigationCounts } from './api';
import { Icon } from './icons';
import { Dashboard } from './Dashboard';
import { SessionPage } from './SessionPage';
import { FeatureBoundary, PageBoundary } from './FeatureBoundary';
import { SidebarNavigation } from './SidebarNavigation';
import { teamsApi, type MyLimits } from './teams-api';
import { SharedRedeemPage } from './ShareControl';
import { useSessionNotificationState, useSessionNotifications } from './useSessionNotifications';
import { createPollingTask } from './polling-task';
import { notifyQueueChanged, queueApi } from './queue-api';
import { settingsApi } from './settings-api';
import { applyUserPreferences, restoreUserPreferences } from './user-preferences';
import { LoadingDialog } from './LoadingDialog';
import { RentDeviceModal } from './RentDeviceModal';
import { rentableDevices } from './devices';
import './Devices.css';
import { useNotifications } from './notifications';
import { canChooseData, SessionConfirmDialog } from './SessionConfirmDialog';

import { navigate, routeFromHash, routeTitle, type Route, type Page } from './app-routes';

const TokenManager = lazy(() => import('./TokenManager').then(module => ({ default: module.TokenManager })));
const UserSettingsPage = lazy(() => import('./UserSettingsPage').then(module => ({ default: module.UserSettingsPage })));
const CreateSessionModal = lazy(() => import('./CreateSessionModal').then(module => ({ default: module.CreateSessionModal })));

function displayError(error: unknown): string {
  return error instanceof Error ? error.message : t('ui.8f9c4884b8f9');
}

function expectedStopState(session?: DeviceSession): 'starting' | undefined {
  return session?.status === 'starting' && session.diskMode ? session.status : undefined;
}

export default function App() {
  useInterfaceLanguage();
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState('');
  const [route, setRoute] = useState<Route>(routeFromHash);
  const notificationState = useSessionNotificationState();
  const { reset: resetSessionNotifications, setMissingSession } = notificationState;
  const [hosts, setHosts] = useState<Host[]>([]);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [adminProfiles, setAdminProfiles] = useState<Profile[]>([]);
  const [sessions, setSessions] = useState<DeviceSession[]>([]);
  const [navigationCounts, setNavigationCounts] = useState<NavigationCounts | null>(null);
  const navigationTask = useRef<ReturnType<typeof createPollingTask> | null>(null);
  const [myLimits, setMyLimits] = useState<MyLimits | null>(null);
  const [inventoryLoading, setInventoryLoading] = useState(true);
  const [inventoryError, setInventoryError] = useState('');
  const [modal, setModal] = useState<'create' | 'rent' | null>(null);
  const [confirm, setConfirm] = useState<{ id: string; kind: 'release' | 'kill'; session?: DeviceSession } | null>(null);
  const [logoutOpen, setLogoutOpen] = useState(false);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmError, setConfirmError] = useState('');
  useEffect(() => setConfirmError(''), [confirm?.id, confirm?.kind]);
  const { notify, clear: clearNotifications } = useNotifications();
  const setToast = useCallback((message: string) => notify({ kind: 'info', title: message }), [notify]);
  const [mobileNav, setMobileNav] = useState(false);
  const [compactSidebar, setCompactSidebar] = useState(() => {
    try { return localStorage.getItem('rdf-sidebar-compact') === 'true'; }
    catch { return false; }
  });
  const toggleSidebar = () => {
    const compact = !compactSidebar;
    setCompactSidebar(compact);
    try { localStorage.setItem('rdf-sidebar-compact', String(compact)); }
    catch { /* Storage is optional. */ }
  };
  const inventoryRequest = useRef(0);
  const countsInvalidated = useRef(false);
  const activeAccount = useRef<User | null>(null);
  const releaseAllPending = useRef(false);
  const selectAccount = useCallback((next: User | null) => {
    activeAccount.current = next;
    countsInvalidated.current = false;
    navigationTask.current?.dispose();
    setNavigationCounts(null);
    setUser(next);
    // Boot, sign-in and permission changes already supplied a verified account.
    // The first totals need not wait for the inventory's second /me request.
    navigationTask.current = next ? createPollingTask(api.navigationCounts, setNavigationCounts) : null;
    void navigationTask.current?.run();
  }, []);

  const bootRequest = useRef<AbortController | null>(null);
  const boot = useCallback(async () => {
    bootRequest.current?.abort();
    const controller = new AbortController();
    bootRequest.current = controller;
    const { signal } = controller;
    setBooting(true); setBootError('');
    try {
      const nextConfig = await api.config(signal);
      if (signal.aborted) return;
      setConfig(nextConfig);
      const account = await api.me(signal).catch(cause => {
        if (cause instanceof ApiError && cause.status === 401) return null;
        throw cause;
      });
      if (!signal.aborted) selectAccount(account);
    } catch (cause) {
      if (!signal.aborted) setBootError(displayError(cause));
    } finally {
      if (!signal.aborted) { bootRequest.current = null; setBooting(false); }
    }
  }, [selectAccount]);

  useEffect(() => {
    void boot();
    return () => { bootRequest.current?.abort(); navigationTask.current?.dispose(); };
  }, [boot]);
  useEffect(() => {
    if (!user) { restoreUserPreferences(); return; }
    restoreUserPreferences(user.id);
    let active = true;
    void settingsApi.preferences().then(preferences => {
      if (active) applyUserPreferences(preferences, user.id);
    }).catch(() => { /* Local copy remains active while the server is unavailable. */ });
    return () => { active = false; };
  }, [user?.id]);
  useEffect(() => {
    setMyLimits(null);
    if (!user) return;
    let active = true;
    void teamsApi.limits().then(value => { if (active) setMyLimits(value); }).catch(() => { /* The global limit stays in effect. */ });
    return () => { active = false; };
  }, [user?.id]);
  useEffect(() => {
    const expireSession = () => {
      inventoryRequest.current += 1;
      clearNotifications(); resetSessionNotifications();
      selectAccount(null); setHosts([]); setProfiles([]); setAdminProfiles([]); setSessions([]);
      setInventoryLoading(true); setInventoryError('');
      setModal(null); setConfirm(null); setLogoutOpen(false); navigate({ page: 'overview' });
    };
    window.addEventListener('rdf:unauthorized', expireSession);
    return () => window.removeEventListener('rdf:unauthorized', expireSession);
  }, [clearNotifications, resetSessionNotifications, selectAccount]);
  useEffect(() => { const listener = () => { setRoute(routeFromHash()); window.scrollTo(0, 0); }; window.addEventListener('hashchange', listener); return () => window.removeEventListener('hashchange', listener); }, []);

  const { observeSession, markStarting } = useSessionNotifications(user, route.page, notificationState);
  const anonymousAuth = config?.authMethods.includes('none') ?? false;
  const loadInventory = useCallback(async (reason: 'initial' | 'poll' | 'change' = 'change') => {
    if (!user || activeAccount.current !== user) return;
    const requestId = ++inventoryRequest.current;
    if (reason === 'change') countsInvalidated.current = true;
    setInventoryError('');
    try {
      const confirmed = await api.me();
      if (requestId !== inventoryRequest.current) return;
      // Cookies can change in another tab. Discard this view before fetching data for a different account.
      if (confirmed?.id !== user.id) {
        window.dispatchEvent(new Event('rdf:unauthorized'));
        if (anonymousAuth && confirmed) void boot();
        return;
      }
      if (JSON.stringify([confirmed.role, confirmed.roleId, confirmed.roleName, confirmed.roleBuiltin, confirmed.permissions])
        !== JSON.stringify([user.role, user.roleId, user.roleName, user.roleBuiltin, user.permissions])) {
        selectAccount(confirmed);
        return;
      }
      // Focus and timer ticks share the pending read. Only a change to the
      // underlying data needs to replace a potentially obsolete request.
      if (countsInvalidated.current) {
        countsInvalidated.current = false;
        void navigationTask.current?.refresh();
      } else if (reason === 'poll') void navigationTask.current?.run();
      const [nextHosts, nextProfiles, nextSessions, nextAdminProfiles] = await Promise.all([api.hosts(), api.profiles(), can(user, 'sessions.view') ? api.sessions() : Promise.resolve([]), can(user, 'profiles.view') ? api.adminProfiles() : Promise.resolve([])]);
      if (requestId !== inventoryRequest.current) return;
      nextSessions.forEach(observeSession);
      setHosts(nextHosts); setProfiles(nextProfiles); setSessions(nextSessions); setAdminProfiles(nextAdminProfiles);
    } catch (cause) {
      if (requestId !== inventoryRequest.current) return;
      if (cause instanceof ApiError && cause.status === 401) window.dispatchEvent(new Event('rdf:unauthorized'));
      else setInventoryError(displayError(cause));
    }
    finally { if (requestId === inventoryRequest.current) setInventoryLoading(false); }
  }, [user, observeSession, anonymousAuth, boot, selectAccount]);
  const sessionNotFound = useCallback((id: string, reason?: SessionEndReason) => {
    const current = routeFromHash();
    if (current.page !== 'session' || current.id !== id) return;
    // Replace the broken URL so browser Back does not reopen the missing session.
    window.history.replaceState(window.history.state, '', '#/overview');
    setRoute({ page: 'overview' });
    window.scrollTo(0, 0);
    setConfirm(null);
    setSessions(items => items.filter(session => session.id !== id));
    setMissingSession({ id, reason });
    void loadInventory();
  }, [loadInventory, setMissingSession]);

  // Every click on a sidebar entry reloads the data and remounts the page, even when it is already open.
  const [refreshKey, setRefreshKey] = useState(0);
  const refreshView = () => { setMobileNav(false); setRefreshKey(value => value + 1); void loadInventory('poll'); };

  useEffect(() => {
    if (!user) return;
    void loadInventory('initial');
    const timer = window.setInterval(() => void loadInventory('poll'), 10000);
    const refreshOnFocus = () => void loadInventory('poll');
    window.addEventListener('focus', refreshOnFocus);
    return () => { window.clearInterval(timer); window.removeEventListener('focus', refreshOnFocus); };
  }, [user, loadInventory]);


  const createSession = async (dialog: HTMLElement, hostId: string, profileId: string, adbKeyId: string | null, gpuMode?: 'software' | 'nvidia', storage?: { diskGb?: number; sdcardGb?: number }, launchOptions?: SessionLaunchOptions, count = 1) => {
    const notificationKey = `launch-request:${Date.now()}`;
    notify({ kind: 'info', pending: true, title: t('ui.1f7b094bc0fa'), message: count > 1 ? t('ui.27d547d26819', { p0: count }) : profiles.find(profile => profile.id === profileId)?.name, key: notificationKey, dialog });
    let first: { id: string };
    try { first = await api.createSession(hostId, profileId, adbKeyId, gpuMode, storage, launchOptions); }
    catch (error) {
      const noSlots = error instanceof ApiError && error.status === 409 && error.code === 'no_free_slots';
      notify({ kind: noSlots ? 'info' : 'error', pending: false, title: noSlots ? localizeText(error.message) : t('ui.37f039b09ee3'),
        ...(!noSlots ? { message: displayError(error) } : {}), key: notificationKey, dialog });
      throw error;
    }
    markStarting(first.id);
    if (count <= 1) {
      setModal(null); notify({ kind: 'info', title: t('ui.12ddafe21676'), message: t('ui.71565c75af24', { p0: first.id.slice(0, 8) }), key: notificationKey });
      navigate({ page: 'session', id: first.id }); void loadInventory();
      return;
    }
    let started = 1;
    let failure = '';
    let queued = 0, queueTotal = 0;
    const queueKeys = Array.from({ length: count }, () => requestKey());
    for (; started < count; started++) {
      try { const next = await api.createSession(hostId, profileId, adbKeyId, gpuMode, storage, launchOptions); markStarting(next.id); }
      catch (cause) {
        if (cause instanceof ApiError && cause.status === 409 && cause.code === 'no_free_slots') {
          queueTotal = count - started;
          try {
            for (let position = started; position < count; position++) {
              await queueApi.join({ hostId, profileId, saveOnStop: true, adbKeyId, gpuMode, ...storage, launchOptions }, queueKeys[position]);
              queued++;
            }
          } catch (queueError) { failure = displayError(queueError); }
          finally { notifyQueueChanged(); }
        } else failure = displayError(cause);
        break;
      }
    }
    setModal(null);
    const queueMessage = queueTotal ? queued === queueTotal
      ? `${t('ui.a17fda82f223')} (${queued}/${queueTotal})`
      : t('queue.partialJoined', { queued, total: queueTotal }) : '';
    notify({ kind: failure ? 'error' : 'info', title: failure ? t('ui.cefca364c3cd', { p0: started, p1: count }) : t('ui.f6a94ecaf30b', { p0: started }),
      ...(queueMessage || failure ? { message: [queueMessage, failure].filter(Boolean).join(' ') } : {}), key: notificationKey });
    await loadInventory(); navigate({ page: 'overview' });
  };

  const releaseAllSessions = async (targets: DeviceSession[], action?: DataAction): Promise<boolean> => {
    if (releaseAllPending.current || !targets.length) return false;
    releaseAllPending.current = true;
    const key = 'sessions.bulkRelease';
    notify({ kind: 'info', pending: true, title: t('sessions.bulkReleasePending'), key });
    try {
      const results = await Promise.allSettled(targets.map(session =>
        api.releaseSession(session.id, user && canChooseData(session, user.id) ? action : undefined, expectedStopState(session))));
      const accepted = new Map<string, boolean>();
      const failed: string[] = [];
      results.forEach((result, index) => {
        const session = targets[index]!;
        if (result.status === 'fulfilled') accepted.set(session.id, result.value.released === true);
        else failed.push((session.label || session.profileName || t('ui.f7aa03484689')) + ' · #' + session.id.slice(0, 8) + ': ' + displayError(result.reason));
      });
      inventoryRequest.current += 1;
      setSessions(items => items.flatMap(session => !accepted.has(session.id) ? [session]
        : accepted.get(session.id) ? [] : [{ ...session, status: 'stopping' as const, recovering: false }]));
      notify({ kind: failed.length ? 'error' : 'info', title: t(failed.length ? 'sessions.bulkReleaseFailed' : 'sessions.bulkReleaseAccepted'),
        message: failed.length ? t('sessions.bulkReleaseSummary', { p0: accepted.size, p1: failed.length })
          : action === 'save' ? undefined : t('sessions.bulkReleaseCleanup', { p0: accepted.size }),
        ...(failed.length ? { details: failed.join('\n') } : {}), key });
      void loadInventory();
      return failed.length === 0;
    } finally { releaseAllPending.current = false; }
  };

  const confirmAction = async (dataAction?: DataAction) => {
    if (!confirm || confirmBusy) return;
    const action = confirm;
    const session = action.session ?? sessions.find(item => item.id === action.id);
    const name = session?.label?.trim() || session?.profileName?.trim() || profiles.find(profile => profile.id === session?.profileId)?.name || t('ui.f7aa03484689');
    const identity = `${name} · #${action.id.slice(0, 8)}`;
    setConfirmBusy(true); setConfirmError('');
    try {
      const result = action.kind === 'kill'
        ? await api.killSession(action.id)
        : await api.releaseSession(action.id, dataAction, expectedStopState(session));
      // Acceptance is durable on the server. Leave immediately; neither device
      // cleanup nor a slow inventory refresh should hold the user on this page.
      inventoryRequest.current += 1;
      setSessions(items => result.released
        ? items.filter(session => session.id !== action.id)
        : items.map(session => session.id === action.id ? { ...session, status: 'stopping', recovering: false } : session));
      setConfirm(null);
      const currentRoute = routeFromHash();
      if (currentRoute.page === 'session' && currentRoute.id === action.id) navigate({ page: 'overview' });
      const keeping = dataAction === 'save' || (!dataAction && session?.diskMode === 'saved');
      notify(keeping
        ? { kind: 'info', title: t(result.released ? 'ui.81c7e64d3d07' : 'ui.a5d1f400c97e'), message: identity + '. ' + t('vd.keep') }
        : result.released
        ? { kind: 'info', title: t('ui.81c7e64d3d07'), message: t('ui.b3d7e4123e9b', { p0: identity }) }
        : { kind: 'info', title: t('ui.a5d1f400c97e'), message: t('ui.baf3714c873c', { p0: identity }) });
      void loadInventory();
    } catch (cause) { setConfirmError(displayError(cause)); }
    finally { setConfirmBusy(false); }
  };

  const logout = async () => {
    try { await api.logout(); }
    catch (cause) {
      if (!(cause instanceof ApiError) || cause.status !== 401) {
        throw cause;
      }
    }
    window.dispatchEvent(new Event('rdf:unauthorized'));
  };

  const routeDenied = user && (
    (route.page === 'admin' && !can(user, sectionPermission[route.section])) ||
    (route.page === 'hosts' && !can(user, 'nodes.view')) ||
    (route.page === 'tokens' && !can(user, 'tokens.personal')) ||
    ((route.page === 'session' || route.page === 'overview') && !can(user, 'sessions.view'))
  );
  const allowedRoute: Route = routeDenied ? { page: can(user, 'sessions.view') ? 'overview' : 'account' } : route;
  const appTitle = t('app.title');
  const ready = !booting && !bootError && Boolean(config);
  const showingLogin = ready && !user;
  const pageTitle = ready && user ? routeTitle(allowedRoute) : undefined;
  const tabTitle = pageTitle ? `${pageTitle} · ${appTitle}` : appTitle;
  useEffect(() => {
    if (!showingLogin) document.title = tabTitle;
  }, [showingLogin, tabTitle]);

  if (booting) return <div className="boot-screen"><Brand /><div className="loading-ring" /><span>{t('ui.808f3aae25c0')}</span></div>;
  if (bootError || !config) return <div className="boot-screen"><Brand /><div className="boot-error"><Icon name="alert" size={25} /><h1>{t('ui.b323a1b637de')}</h1><p>{bootError || t('ui.7f8942516a7e')}</p><button className="button primary" onClick={() => void boot()}>{t('ui.5189135a6110')}</button></div></div>;
  if (!user) return <Login config={config} onLogin={next => { inventoryRequest.current += 1; setInventoryLoading(true); selectAccount(next); }} />;

  const confirmedSession = confirm ? confirm.session ?? sessions.find(session => session.id === confirm.id) : undefined;
  const confirmContext = confirm ? {
    id: confirm.id,
    profile: confirmedSession?.label || confirmedSession?.profileName || profiles.find(profile => profile.id === confirmedSession?.profileId)?.name || t('ui.85e2179937ff'),
    owner: confirmedSession?.ownerName || confirmedSession?.ownerId,
    host: confirmedSession?.hostName || hosts.find(host => host.id === confirmedSession?.hostId)?.name || confirmedSession?.hostId
  } : null;
  const currentPage: Page = allowedRoute.page === 'session' || allowedRoute.page === 'shared' ? 'overview' : allowedRoute.page;
  return <AccessProvider user={user}><div className="app-shell">
    <aside className={`sidebar ${mobileNav ? 'mobile-open' : ''}`} data-compact={compactSidebar || undefined}>
      <div className="sidebar-brand">
        <a className="brand-link" href="#/overview" aria-label={t('ui.dc22f0654c57')} onClick={refreshView}><Brand /></a>
        <button type="button" className="icon-button sidebar-toggle" aria-controls="app-sidebar-navigation" aria-expanded={!compactSidebar}
          aria-label={t(compactSidebar ? 'navigation.expand' : 'navigation.collapse')} title={t(compactSidebar ? 'navigation.expand' : 'navigation.collapse')} onClick={toggleSidebar}>
          <Icon name={compactSidebar ? 'sidebarExpand' : 'sidebarCollapse'} />
        </button>
        <button type="button" className="icon-button mobile-close" onClick={() => setMobileNav(false)} aria-label={t('ui.980d22e392a7')}><Icon name="close" size={20} /></button>
      </div>
      <SidebarNavigation page={currentPage} section={allowedRoute.page === 'admin' ? allowedRoute.section : undefined} user={user} counts={navigationCounts} onNavigate={refreshView} />
      <div className="sidebar-bottom">
        <button type="button" className={`side-profile ${currentPage === 'account' ? 'active' : ''}`} onClick={() => { navigate({ page: 'account' }); refreshView(); }} title={`${t('ui.32fe3de56050')} · ${user.displayName || user.username}`} aria-label={t('ui.32fe3de56050')}>
          <span className="avatar">{(user.displayName || user.username).slice(0, 1).toUpperCase()}{user.role === 'admin' && <span className="role-badge" aria-label={t('ui.6c7719973e58')}><Icon name="shield" size={10} strokeWidth={2.6} /></span>}</span>
          <span className="side-profile-name">{user.displayName || user.username}<small>{roleLabel(user)}</small></span>
        </button>
        <button type="button" className="side-logout" aria-label={t('ui.5690c2e63b9d')} title={t('ui.5690c2e63b9d')} onClick={() => setLogoutOpen(true)}><Icon name="logout" size={20} /><span>{t('ui.5690c2e63b9d')}</span></button>
      </div>
    </aside>
    {mobileNav && <div className="nav-scrim" onClick={() => setMobileNav(false)} />}
    <div className="app-main">
      <FormSaveDock />
      <header className="topbar">
        <button className="icon-button mobile-menu" onClick={() => setMobileNav(true)} aria-label={t('ui.b2bbe9885780')}>
          <Icon name="menu" size={21} />
        </button>
        <div className="topbar-context"><span className="connection-dot" />{t('ui.297c7852691a')}</div>
        <div className="topbar-user"><span className="avatar">{(user.displayName || user.username).slice(0, 1).toUpperCase()}</span><span>{user.displayName || user.username}<small>{roleLabel(user)}</small></span></div>
      </header>
      <main key={refreshKey} className={allowedRoute.page === 'session' ? 'main-content session-main' : `main-content page-${allowedRoute.page}`}>
        {allowedRoute.page === 'shared' ?
          <SharedRedeemPage token={allowedRoute.token} onOpen={id => navigate({ page: 'session', id })}
            onCancel={() => setRoute({ page: 'overview' })} />
        : allowedRoute.page === 'session' ?
          <FeatureBoundary key={user.id + ':' + allowedRoute.id}>
            <SessionPage sessionId={allowedRoute.id} user={user} profiles={profiles}
              onBack={() => navigate({ page: 'overview' })} onNotFound={sessionNotFound}
              onRelease={session => setConfirm({ id: session.id, kind: 'release', session })}
              onKill={can(user, 'sessions.manageAll') ? session => setConfirm({ id: session.id, kind: 'kill', session }) : undefined}
              onObserved={observeSession} onUpdated={() => void loadInventory()} />
          </FeatureBoundary>
        : allowedRoute.page === 'tokens' || allowedRoute.page === 'account' ?
          <PageBoundary key={user.id + ':' + allowedRoute.page}>
            {allowedRoute.page === 'tokens'
              ? <TokenManager user={user} onChanged={() => void loadInventory()} />
              : <UserSettingsPage user={user} />}
          </PageBoundary>
        : <Dashboard user={user} sessionLimitValue={myLimits?.maxSessions ?? config.limits?.maxSessionsPerUser ?? 0}
            hosts={hosts} profiles={profiles} adminProfiles={adminProfiles} sessions={sessions}
            page={allowedRoute.page} adminSection={allowedRoute.page === 'admin' ? allowedRoute.section : undefined}
            loading={inventoryLoading} error={localizeText(inventoryError)} allowLocalUsers={config.authMethods.includes('local')}
            onRefresh={() => void loadInventory()} onCreate={() => setModal('create')} onRent={() => setModal('rent')}
            onOpen={id => navigate({ page: 'session', id })} onRelease={id => setConfirm({ id, kind: 'release' })}
            onKill={id => setConfirm({ id, kind: 'kill' })} onReleaseAll={releaseAllSessions} />}
      </main>
    </div>
    {logoutOpen && <LogoutDialog onClose={() => setLogoutOpen(false)} onConfirm={logout} />}
    {modal === 'rent' && <RentDeviceModal devices={rentableDevices(hosts)} onClose={() => setModal(null)}
      onRented={session => {
        setModal(null); setToast(t('ui.b4976e1c20a1')); void loadInventory(); navigate({ page: 'session', id: session.id });
      }} />}
    {modal === 'create' &&
      <FeatureBoundary onClose={() => setModal(null)} title={t('ui.f7556fd66224')}>
        <Suspense fallback={<LoadingDialog onClose={() => setModal(null)} title={t('ui.f7556fd66224')}/>}>
          <CreateSessionModal userId={user.id} canConfigureContainer={can(user, 'sessions.configure')} hosts={hosts} profiles={profiles}
            allowedProfileIds={user.role === 'admin' ? null : myLimits?.allowedProfileIds ?? null}
            onClose={() => setModal(null)} onCreate={createSession}
            onQueued={() => { setModal(null); setToast(t('ui.a17fda82f223')); }} />
        </Suspense>
      </FeatureBoundary>}
    {confirm && confirmContext && <SessionConfirmDialog key={[confirm.id, confirmedSession?.status, confirmedSession?.diskMode].join('/')} error={confirmError} context={confirmContext}
      canSave={canChooseData(confirmedSession, user.id)} saved={confirmedSession?.diskMode === 'saved'} force={confirm.kind === 'kill'}
      busy={confirmBusy} onClose={() => setConfirm(null)} onConfirm={action => void confirmAction(action)} />}
  </div></AccessProvider>;
}
