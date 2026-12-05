import React, { useEffect, useState } from 'react';
import { desktopApi } from './services/desktopApi';
import { tauriBridge } from './services/tauriBridge';
import { continuousMonitor } from './services/continuousMonitor';
import { AuthSplitLayout } from './layouts/AuthSplitLayout';
import { WorkspaceShell } from './layouts/WorkspaceShell';
import { FaceChallengePanel } from './components/FaceChallengePanel';
import { VoiceChallengePanel } from './components/VoiceChallengePanel';
import { LoginPage, RecoveryVerifyPage, WelcomePage } from './pages/WelcomeLoginPages';
import { EnrollmentWizardPage, TotpVerifyPage } from './pages/MfaPages';
import {
  AppSettingsPage,
  ConsentSettingsPage,
  DashboardPage,
  DevicesPage,
  SecurityActivityPage,
  SessionsPage,
} from './pages/WorkspacePages';
import type {
  AuthScreen,
  AuthUser,
  BackendHealthStatus,
  DesktopDeviceIdentity,
} from './types/auth';

export const App: React.FC = () => {
  const [screen, setScreen] = useState<AuthScreen>('WELCOME');
  const [device, setDevice] = useState<DesktopDeviceIdentity | null>(null);
  const [health, setHealth] = useState<BackendHealthStatus | null>(null);
  const [hasSavedSession, setHasSavedSession] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);

  // Ephemeral pre-auth state (in memory only)
  const [challengeSessionId, setChallengeSessionId] = useState<string | null>(null);
  const [enrollmentToken, setEnrollmentToken] = useState<string | null>(null);
  const [pendingEmail, setPendingEmail] = useState<string>('');
  const [recoveryOnly, setRecoveryOnly] = useState(false);

  // Authenticated state (accessToken lives solely inside desktopApi memory)
  const [user, setUser] = useState<AuthUser | null>(null);
  const [stepUpNotice, setStepUpNotice] = useState<string | null>(null);
  const [continuousStatus, setContinuousStatus] = useState<{
    sessionStatus: string;
    continuousState: string;
    lastHeartbeatAt?: string;
  }>({ sessionStatus: 'ACTIVE', continuousState: 'NORMAL' });

  const refreshHealth = async () => {
    const h = await desktopApi.getSystemReady();
    setHealth(h);
  };

  useEffect(() => {
    void desktopApi.ensureDeviceIdentity().then(setDevice).catch(() => {});
    void tauriBridge.hasSavedSession().then(setHasSavedSession).catch(() => {});
    void refreshHealth();

    const unsub = desktopApi.onSessionEvent((ev) => {
      if (ev.type === 'STEP_UP_REQUIRED') {
        setStepUpNotice(ev.reason);
      } else {
        continuousMonitor.stop();
        desktopApi.setAccessToken(null);
        setUser(null);
        setRestoreError(ev.reason);
        setScreen('LOGIN');
      }
    });
    return unsub;
  }, []);

  const enterAuthenticatedWorkspace = async (authUser: AuthUser) => {
    setUser(authUser);
    setStepUpNotice(null);
    setRestoreError(null);
    setScreen('DASHBOARD');

    try {
      const consent = await desktopApi.getBiometricConsent();
      continuousMonitor.setConsent(consent.behavioralConsent, consent.continuousCameraConsent);
    } catch {
      continuousMonitor.setConsent(false, false);
    }

    continuousMonitor.start({
      onStatusUpdate: (s) => {
        setContinuousStatus({
          sessionStatus: s.sessionStatus,
          continuousState: s.continuousState,
          lastHeartbeatAt: s.lastHeartbeatAt,
        });
      },
      onStepUpRequired: (reason) => setStepUpNotice(reason),
      onLockedOrRevoked: (reason) => {
        continuousMonitor.stop();
        desktopApi.setAccessToken(null);
        void tauriBridge.deleteRefreshToken().catch(() => {});
        setUser(null);
        setHasSavedSession(false);
        setRestoreError(reason);
        setScreen('LOGIN');
      },
    });
  };

  const handleRestoreSavedSession = async () => {
    setRestoring(true);
    setRestoreError(null);
    try {
      const refreshed = await desktopApi.refreshActiveSession();
      const me = await desktopApi.getMe().catch(() => refreshed.user);
      await enterAuthenticatedWorkspace(me);
    } catch (err: any) {
      setHasSavedSession(false);
      setRestoreError(
        err?.message || 'Saved session could not be restored. Please sign in again.'
      );
    } finally {
      setRestoring(false);
    }
  };

  const handleLogout = async () => {
    continuousMonitor.stop();
    await desktopApi.logout();
    setUser(null);
    setChallengeSessionId(null);
    setEnrollmentToken(null);
    setStepUpNotice(null);
    setHasSavedSession(false);
    setScreen('WELCOME');
  };

  const handleTerminatedRedirect = (reason: string) => {
    continuousMonitor.stop();
    setUser(null);
    setHasSavedSession(false);
    setRestoreError(reason);
    setScreen('LOGIN');
  };

  // Pre-auth standalone settings screen
  if (!user && screen === 'SETTINGS') {
    return (
      <AuthSplitLayout stepLabel="SETTINGS & POSTURE" device={device} health={health}>
        <AppSettingsPage onBack={() => setScreen('WELCOME')} />
      </AuthSplitLayout>
    );
  }

  if (!user) {
    return (
      <AuthSplitLayout stepLabel={`PHASE: ${screen}`} device={device} health={health}>
        {screen === 'WELCOME' && (
          <WelcomePage
            hasSavedSession={hasSavedSession}
            restoring={restoring}
            restoreError={restoreError}
            device={device}
            health={health}
            onRestoreSession={() => void handleRestoreSavedSession()}
            onGoLogin={() => {
              setRestoreError(null);
              setScreen('LOGIN');
            }}
            onOpenSettings={() => setScreen('SETTINGS')}
          />
        )}

        {screen === 'LOGIN' && (
          <LoginPage
            onLoginChallenge={(sid, _uid, email) => {
              setChallengeSessionId(sid);
              setPendingEmail(email);
              setScreen('FACE_VERIFY');
            }}
            onRequiresEnrollment={(eTok, _uid, email) => {
              setEnrollmentToken(eTok);
              setPendingEmail(email);
              setRecoveryOnly(false);
              setScreen('ENROLLMENT');
            }}
            onBackWelcome={() => setScreen('WELCOME')}
          />
        )}

        {screen === 'ENROLLMENT' && enrollmentToken && (
          <EnrollmentWizardPage
            enrollmentToken={enrollmentToken}
            userEmail={pendingEmail}
            recoveryReenrollOnly={recoveryOnly}
            onFinishedEnrollment={() => {
              setEnrollmentToken(null);
              setRecoveryOnly(false);
              setScreen('LOGIN');
            }}
            onCancel={() => {
              setEnrollmentToken(null);
              setScreen('LOGIN');
            }}
          />
        )}

        {screen === 'FACE_VERIFY' && challengeSessionId && (
          <FaceChallengePanel
            mode="VERIFY"
            sessionId={challengeSessionId}
            onSuccess={() => setScreen('VOICE_VERIFY')}
            onCancel={() => setScreen('LOGIN')}
          />
        )}

        {screen === 'VOICE_VERIFY' && challengeSessionId && (
          <VoiceChallengePanel
            mode="VERIFY"
            sessionId={challengeSessionId}
            onSuccess={() => setScreen('TOTP_VERIFY')}
            onCancel={() => setScreen('LOGIN')}
          />
        )}

        {screen === 'TOTP_VERIFY' && challengeSessionId && (
          <TotpVerifyPage
            sessionId={challengeSessionId}
            onAuthenticated={(res) => {
              void enterAuthenticatedWorkspace(res.user);
            }}
            onUseRecovery={() => setScreen('RECOVERY_VERIFY')}
            onCancel={() => setScreen('LOGIN')}
          />
        )}

        {screen === 'RECOVERY_VERIFY' && challengeSessionId && (
          <RecoveryVerifyPage
            sessionId={challengeSessionId}
            onRecovered={(newEnrollTok) => {
              setEnrollmentToken(newEnrollTok);
              setRecoveryOnly(true);
              setScreen('ENROLLMENT');
            }}
            onBack={() => setScreen('TOTP_VERIFY')}
          />
        )}
      </AuthSplitLayout>
    );
  }

  return (
    <WorkspaceShell
      currentScreen={screen}
      onNavigate={setScreen}
      onLogout={() => void handleLogout()}
      user={user}
      health={health}
      continuousStatus={continuousStatus}
      stepUpNotice={stepUpNotice}
      onTriggerStepUp={() => void handleLogout()}
    >
      {screen === 'DASHBOARD' && (
        <DashboardPage
          user={user}
          device={device}
          health={health}
          continuousStatus={continuousStatus}
          onRotateToken={async () => {
            const rotated = await desktopApi.refreshActiveSession();
            if (rotated?.user) setUser(rotated.user);
          }}
          onRefreshHealth={refreshHealth}
        />
      )}
      {screen === 'DEVICES' && (
        <DevicesPage
          currentDeviceId={device?.deviceId}
          onSessionTerminated={handleTerminatedRedirect}
        />
      )}
      {screen === 'SESSIONS' && (
        <SessionsPage onSessionTerminated={handleTerminatedRedirect} />
      )}
      {screen === 'ACTIVITY' && <SecurityActivityPage />}
      {screen === 'CONSENT' && (
        <ConsentSettingsPage
          onConsentSynced={(c) =>
            continuousMonitor.setConsent(c.behavioralConsent, c.continuousCameraConsent)
          }
        />
      )}
      {screen === 'SETTINGS' && <AppSettingsPage />}
    </WorkspaceShell>
  );
};

export default App;
